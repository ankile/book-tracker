import * as functions from "firebase-functions/v1";
import {logger} from "firebase-functions/logger";
import {defineJsonSecret} from "firebase-functions/params";
import {takeColdStart} from "./phaseTiming";
import {env} from "node:process";
import {setTimeout as delay} from "node:timers/promises";
import {
  decodeBooksApiVolume,
  decodeIsbnLookupRequest,
  GoogleVolumeInfo,
} from "./decoders";
import {requireLiveUser, requireVerifiedUid} from "./callerGuards";
import {CALLABLE_MAX_INSTANCES, FUNCTIONS_RUNTIME_SERVICE_ACCOUNT} from "./runtime";

interface FunctionConfig {
  booksapi: {
    key: string;
    url: string;
  };
}

const runtimeConfig =
  defineJsonSecret<FunctionConfig>("FUNCTIONS_CONFIG_EXPORT");

// One retry for a 429/5xx, each attempt cut off after 5 s and the whole
// lookup — both attempts, the backoff and reading the body — after 8 s.
// The client gives this source 10 s (src/lib/utils/isbnLookup.ts), which
// leaves room for a cold start; without these bounds a stuck request ran
// to the 60 s function timeout and held the Look up button with it.
const GOOGLE_BOOKS_MAX_ATTEMPTS = 2;
const GOOGLE_BOOKS_ATTEMPT_TIMEOUT_MS = 5_000;
const GOOGLE_BOOKS_TOTAL_TIMEOUT_MS = 8_000;
const GOOGLE_BOOKS_RETRY_DELAY_MS = 250;

// No per-user lookup quota. It was a Firestore transaction in front of
// every lookup, and what it guarded is free: the Google Books API key
// carries no billing, only Google's per-project daily request quota, so
// the most a verified, App-Check-attested account can do by looping is
// spend that quota and leave lookups answering "unavailable" until it
// resets — $0. The instance cap still bounds invocations.

const invalidArgument = (message: string): never => {
  throw new functions.https.HttpsError("invalid-argument", message);
};

function retryableGoogleBooksStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

async function fetchGoogleBooksJson(url: string, total: AbortSignal): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    const signal = AbortSignal.any([total, AbortSignal.timeout(GOOGLE_BOOKS_ATTEMPT_TIMEOUT_MS)]);
    const response = await fetch(url, {signal});
    if (response.ok) return await response.json();
    const retryable = retryableGoogleBooksStatus(response.status);
    if (!retryable || attempt >= GOOGLE_BOOKS_MAX_ATTEMPTS) {
      // Keep transient upstream failures retryable for a later button press.
      throw new functions.https.HttpsError(
        retryable ? "unavailable" : "internal",
        `Google Books request failed with status ${response.status}.`,
      );
    }
    await delay(GOOGLE_BOOKS_RETRY_DELAY_MS, undefined, {signal: total});
  }
}

async function lookupGoogleBooks(isbn: string): Promise<GoogleVolumeInfo | null> {
  const {url, key} = runtimeConfig.value().booksapi;
  const total = AbortSignal.timeout(GOOGLE_BOOKS_TOTAL_TIMEOUT_MS);
  try {
    const result = await fetchGoogleBooksJson(
      `${url}?key=${key}&q=isbn:${isbn}&country=NO`,
      total,
    );
    // No match is a normal answer, not an error: the caller merges
    // whatever it has from Open Library and moves on.
    return decodeBooksApiVolume(result);
  } catch (error) {
    // An attempt's own timeout, or the total one (which also cuts the
    // backoff short, surfacing as an AbortError).
    if (error instanceof functions.https.HttpsError) throw error;
    if (!isTimeout(error) && !total.aborted) throw error;
    throw new functions.https.HttpsError("unavailable", "Google Books did not answer in time.");
  }
}

// Callable, not onRequest: this proxies a metered API key, so it must not
// be reachable without an authenticated caller. (It replaces a public
// `searchisbn` endpoint that was deployed but never called by the app.)
// country is explicit because Google otherwise geolocates the Cloud
// Functions egress IP and can 403 volumes it will serve for a real market.
exports.lookupisbn = functions
  .runWith({
    secrets: [runtimeConfig],
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
    memory: "1GB",
  })
  .region("europe-west1")
  .https.onCall(async (
    data: unknown,
    context,
  ): Promise<{volume: GoogleVolumeInfo | null}> => {
    const coldStart = takeColdStart();
    const startedAt = Date.now();
    const uid = requireVerifiedUid(context);

    // The client normalizes to a checksum-valid ISBN-13 before calling
    // (utils/isbn.ts); anything else is a bug or a hand-rolled request.
    const {isbn} = decodeIsbnLookupRequest(data, invalidArgument);

    // Emulator rehearsals must not consume the production API key or quota.
    // Open Library and Nasjonalbiblioteket can still populate the client; a
    // null Google result exercises the normal partial-source merge path.
    if (env.FUNCTIONS_EMULATOR === "true") {
      await requireLiveUser(uid);
      logger.info("booksapi.lookup_isbn", {
        coldStart,
        found: false,
        emulator: true,
        durationMs: Date.now() - startedAt,
      });
      return {volume: null};
    }

    // The account check and the lookup run together: catalog data is
    // public and the API costs nothing, so the most a deleted account's
    // still-valid token gets is one discarded upstream call. Its refusal
    // still wins over any lookup outcome.
    const [live, volume] = await Promise.allSettled([
      requireLiveUser(uid),
      lookupGoogleBooks(isbn),
    ]);
    if (live.status === "rejected") throw live.reason;
    if (volume.status === "rejected") throw volume.reason;
    logger.info("booksapi.lookup_isbn", {
      coldStart,
      found: volume.value !== null,
      emulator: false,
      durationMs: Date.now() - startedAt,
    });
    return {volume: volume.value};
  });
