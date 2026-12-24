import * as functions from "firebase-functions/v1";
import {logger} from "firebase-functions/logger";
import {takeColdStart} from "./phaseTiming";
import {
  AppleTokenError,
  adminAppleAccounts,
  cachedAppleKeys,
  linkAppleIdentity,
  signInWithAppleIdentity,
  verifyAppleIdentityToken,
} from "./appleNative";
import type {AppleAccounts, AppleIdentity, AppleKeyLookup} from "./appleNative";
import {APPLE_AUTH_MAX_INSTANCES, APPLE_AUTH_RUNTIME_SERVICE_ACCOUNT} from "./runtime";

// auth-applenative: the iPhone shell's Sign in with Apple (appleNative.ts).

// An Apple identity token is about 800 characters; the page's nonce is a
// UUID.
const MAX_ID_TOKEN_LENGTH = 4096;
const MAX_NONCE_LENGTH = 128;
const MAX_UID_LENGTH = 128;

export interface AppleNativeRequest {
  idToken: string;
  rawNonce: string;
  // The account the page means to connect Apple to; absent to sign in.
  linkTo: string | null;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value !== "" && value.length <= max;
}

export function decodeAppleNativeRequest(data: unknown): AppleNativeRequest | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const {idToken, rawNonce, linkTo, ...rest} = data as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (!boundedString(idToken, MAX_ID_TOKEN_LENGTH)) return null;
  if (!boundedString(rawNonce, MAX_NONCE_LENGTH)) return null;
  if (linkTo !== undefined && !boundedString(linkTo, MAX_UID_LENGTH)) return null;
  return {idToken, rawNonce, linkTo: linkTo ?? null};
}

export interface AppleExchange {
  keyFor: AppleKeyLookup;
  accounts: AppleAccounts;
  nowMs: number;
}

// Why a token was refused is logged, never returned: the page shows one
// message either way, and the reason would only help someone forging one.
async function verified(request: AppleNativeRequest, exchange: AppleExchange): Promise<AppleIdentity> {
  try {
    return await verifyAppleIdentityToken(request.idToken, request.rawNonce, exchange.keyFor, exchange.nowMs);
  } catch (error) {
    if (!(error instanceof AppleTokenError)) throw error;
    logger.warn("auth.applenative.rejected", {reason: error.reason});
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Apple sign-in could not be verified.",
      {reason: "apple-token"},
    );
  }
}

// callerUid is the signed-in reader the request came from, or null.
export async function exchangeAppleToken(
  data: unknown,
  callerUid: string | null,
  exchange: AppleExchange,
): Promise<{linked: true} | {customToken: string}> {
  const coldStart = takeColdStart();
  const startedAt = Date.now();
  const request = decodeAppleNativeRequest(data);
  if (request === null) {
    throw new functions.https.HttpsError("invalid-argument", "Invalid Apple sign-in request.");
  }
  if (request.linkTo === null) {
    const signedIn = await signInWithAppleIdentity(await verified(request, exchange), exchange.accounts);
    logger.info("auth.applenative", {mode: "sign-in", coldStart, durationMs: Date.now() - startedAt});
    return signedIn;
  }
  // The page read the account when the reader tapped; a session that
  // changed underneath it must not receive the link. The account comes
  // from the caller's ID token, never from the request.
  if (callerUid === null || callerUid !== request.linkTo) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in to connect Apple.");
  }
  const identity = await verified(request, exchange);
  const linked = await linkAppleIdentity(callerUid, identity, exchange.accounts);
  logger.info("auth.applenative", {mode: "link", coldStart, durationMs: Date.now() - startedAt});
  return linked;
}

const keyFor = cachedAppleKeys();

exports.applenative = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: APPLE_AUTH_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: APPLE_AUTH_MAX_INSTANCES,
    enforceAppCheck: true,
    memory: "1GB",
  })
  .https.onCall((data: unknown, context) =>
    exchangeAppleToken(data, context.auth?.uid ?? null, {
      keyFor,
      accounts: adminAppleAccounts(),
      nowMs: Date.now(),
    }));
