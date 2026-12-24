import * as http from "node:http";
import * as https from "node:https";
import { Buffer } from "node:buffer";
import { env } from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { logger } from "firebase-functions/logger";
import {
  decodeTimeTrackingRequest,
  decodeTimeTrackingResponse,
  TIME_TRACKING_ACTIONS,
} from "../../shared/time-tracking-api";
import type {
  TimeTrackingHttpResult,
  TimeTrackingRequest,
} from "../../shared/time-tracking-api";

// Threeggle's production timer API. A public URL (Threeggle's
// docs/integrations.md), not a secret, so it is code rather than a dotenv
// file: the Functions emulator loads functions/.env.<project> too, and a
// production URL there would turn every emulator call into the
// isolated-mode refusal below. THREEGGLE_API_URL still overrides it.
export const THREEGGLE_PRODUCTION_URL =
  "https://flexible-lapwing-141.convex.site/api/time-tracking/v1";

export function threeggleEndpoint(): URL | null {
  const emulator = env.FUNCTIONS_EMULATOR === "true";
  const configured = env.THREEGGLE_API_URL;
  const localMode = env.THREEGGLE_LOCAL_MODE;
  if (emulator && localMode !== "isolated") {
    if (configured || localMode)
      throw new Error("Emulator Threeggle requires explicit isolated mode.");
    return null;
  }
  // The production default never applies in the emulator: isolated mode
  // names its loopback backend explicitly.
  const target = configured ?? (emulator ? "" : THREEGGLE_PRODUCTION_URL);
  if (!target) throw new Error("Threeggle endpoint has not been configured.");
  const url = new URL(target);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/api/time-tracking/v1"
  ) {
    throw new Error("Invalid Threeggle endpoint.");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (emulator) {
    if (!loopback || url.protocol !== "http:" || !url.port)
      throw new Error("Isolated emulator must use a loopback backend.");
  } else if (
    localMode ||
    url.protocol !== "https:" ||
    loopback ||
    url.hostname === "localhost" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
  ) {
    throw new Error("Production Threeggle requires a public HTTPS endpoint.");
  }
  return url;
}

// Default emulator requests cannot leave this process. Full integration
// tests explicitly opt into a fresh, isolated local backend.
function stub(request: TimeTrackingRequest): TimeTrackingHttpResult {
  if (request.action === "context")
    return {
      status: 200,
      response: {
        apiVersion: 1,
        ok: true,
        result: {
          serviceId: "book-tracker-emulator",
          accountId: "emulator-account",
          actions: [...TIME_TRACKING_ACTIONS],
          serverTime: Date.now(),
          current: null,
          readiness: "ready",
          limits: {
            maxIntervalDurationMs: 2678400000,
            maxOverlapReadDocuments: 256,
          },
        },
      },
    };
  if (request.action === "projects")
    return {
      status: 200,
      response: {
        apiVersion: 1,
        ok: true,
        result: { projects: [{ id: "emulator-reading", name: "Reading" }] },
      },
    };
  return {
    status: 503,
    retryAfter: 30,
    response: {
      apiVersion: 1,
      ok: false,
      error: {
        code: "index_not_ready",
        message: "Use the isolated local backend to test timer writes.",
      },
    },
  };
}

const MAX_RESPONSE_BYTES = 262144;
const REQUEST_TIMEOUT_MS = 30000;

// Node's default undici fetch pool drops idle connections after 4 s, forcing a
// fresh TCP+TLS handshake (~200 ms) between warm timer taps. Persistent
// http/https keep-alive agents reuse sockets across warm invocations (with
// keepAliveMsecs setting the TCP keep-alive probe interval); stale-socket
// drops on a reused socket retry once before any response headers arrive
// (every Threeggle action is read-only or carries an idempotent requestId).
//
// In unit tests (functions/test/setup.cts sets __functionsNetworkDisabled),
// threeggleRequest routes through globalThis.fetch so test containment and
// fetch mocks apply unconditionally.
function useKeepAliveTransport(): boolean {
  return (globalThis as { __functionsNetworkDisabled?: boolean }).__functionsNetworkDisabled !== true;
}

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 4,
});
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 4,
});

interface RawHttpReply {
  status: number;
  ok: boolean;
  retryHeader: string | null;
  bytes: Uint8Array;
}

function isStaleSocketError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ERR_SOCKET_CLOSED" ||
    error.message === "socket hang up"
  );
}

function sendKeepAliveAttempt(
  url: URL,
  token: string,
  bodyBuffer: Buffer,
  signal: AbortSignal,
  allowRetry: boolean,
): Promise<RawHttpReply> {
  return new Promise<RawHttpReply>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Threeggle request timed out."));
      return;
    }
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;
    let headersReceived = false;
    let settled = false;
    let req: http.ClientRequest | undefined;
    const onAbort = () => {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Threeggle request timed out.");
      req?.destroy(reason);
      finish(() => reject(reason));
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req = transport.request(
      url,
      {
        method: "POST",
        agent: isHttps ? httpsAgent : httpAgent,
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": String(bodyBuffer.byteLength),
        },
      },
      (res) => {
        headersReceived = true;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finish(() =>
            reject(new Error("Threeggle redirected the request unexpectedly.")),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish(() =>
              reject(new Error("Threeggle response exceeds the size limit.")),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const retryRaw = res.headers["retry-after"];
          const retryHeader = Array.isArray(retryRaw)
            ? (retryRaw[0] ?? null)
            : (retryRaw ?? null);
          finish(() =>
            resolve({
              status,
              ok: status >= 200 && status < 300,
              retryHeader,
              bytes: Buffer.concat(chunks, size),
            }),
          );
        });
        res.on("error", (err) => finish(() => reject(err)));
      },
    );
    req.on("error", (err) => {
      if (
        allowRetry &&
        !signal.aborted &&
        !headersReceived &&
        req.reusedSocket &&
        isStaleSocketError(err)
      ) {
        finish(() => {
          sendKeepAliveAttempt(url, token, bodyBuffer, signal, false).then(resolve, reject);
        });
        return;
      }
      finish(() =>
        reject(
          signal.aborted && signal.reason instanceof Error
            ? signal.reason
            : err,
        ),
      );
    });
    req.end(bodyBuffer);
  });
}

// Single absolute deadline covering socket queueing, connection, response
// streaming, and any single reused-socket retry.
export async function sendKeepAlivePost(
  url: URL,
  token: string,
  payload: string,
  allowRetry: boolean,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<RawHttpReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Threeggle request timed out."));
  }, timeoutMs);
  try {
    return await sendKeepAliveAttempt(
      url,
      token,
      Buffer.from(payload, "utf8"),
      controller.signal,
      allowRetry,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaFetch(
  url: URL,
  token: string,
  payload: string,
): Promise<RawHttpReply> {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: payload,
  });
  if (!response.body) throw new Error("Threeggle returned an empty response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("Threeggle response exceeds the size limit.");
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    status: response.status,
    ok: response.ok,
    retryHeader: response.headers.get("Retry-After"),
    bytes,
  };
}

export async function threeggleRequest(
  token: string,
  request: TimeTrackingRequest,
): Promise<TimeTrackingHttpResult> {
  const url = threeggleEndpoint();
  if (url === null) return stub(request);
  const started = Date.now();
  const payload = JSON.stringify(decodeTimeTrackingRequest(request));
  const reply = useKeepAliveTransport()
    ? await sendKeepAlivePost(url, token, payload, true)
    : await sendViaFetch(url, token, payload);
  logger.info("threeggle.request", {
    action: request.action,
    status: reply.status,
    ms: Date.now() - started,
  });
  const body: unknown = JSON.parse(new TextDecoder().decode(reply.bytes));
  const decoded = decodeTimeTrackingResponse(body);
  if (!decoded || decoded.ok !== reply.ok)
    throw new Error("Threeggle returned an invalid response.");
  const retryHeader = reply.retryHeader;
  const seconds =
    retryHeader !== null && /^\d+$/.test(retryHeader)
      ? Number(retryHeader)
      : 30;
  return {
    status: reply.status,
    response: decoded,
    retryAfter: Math.min(3600, Math.max(1, seconds)),
  };
}
