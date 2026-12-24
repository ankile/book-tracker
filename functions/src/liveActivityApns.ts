import {connect, constants} from "node:http2";
import type {ClientHttp2Session} from "node:http2";
import {Buffer} from "node:buffer";
import {createPrivateKey, sign} from "node:crypto";
import {logger} from "firebase-functions/logger";
import {APNS_TOPIC} from "./liveActivityProtocol";
import type {Environment} from "./liveActivityProtocol";

// Direct APNs over HTTP/2 with token (.p8) authentication. Nothing here
// knows about Firestore: the device logic takes an ApnsTransport, so tests
// hand it a stub and never reach Apple.

export interface ApnsPush {
  kind: "start" | "end";
  environment: Environment;
  token: string;
  payload: object;
}

export interface ApnsResult {
  status: number;
  reason: string | null;
}

export type ApnsTransport = (_push: ApnsPush) => Promise<ApnsResult>;

export interface ApnsCredentials {
  key: string;
  keyId: string;
  teamId: string;
}

export const APNS_HOSTS: Record<Environment, string> = {
  development: "api.sandbox.push.apple.com",
  production: "api.push.apple.com",
};

// "The token is no longer valid": the only answers that remove a token.
export function deadToken(result: ApnsResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === "BadDeviceToken");
}

// APNs refuses a provider token older than an hour and throttles one that
// is refreshed more often than every 20 minutes; 50 minutes sits between.
export const JWT_LIFETIME_MS = 50 * 60 * 1000;

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export function signApnsJwt(credentials: ApnsCredentials, nowMs: number): string {
  const unsigned = `${base64url({alg: "ES256", kid: credentials.keyId})}.` +
    base64url({iss: credentials.teamId, iat: Math.floor(nowMs / 1000)});
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: createPrivateKey(credentials.key),
    dsaEncoding: "ieee-p1363",
  });
  return `${unsigned}.${signature.toString("base64url")}`;
}

// One signed token per key, reused until it is JWT_LIFETIME_MS old.
export function apnsJwtCache(now: () => number = Date.now) {
  let cached: {keyId: string; teamId: string; issuedAt: number; jwt: string} | null = null;
  return (credentials: ApnsCredentials): string => {
    const at = now();
    if (
      cached === null ||
      cached.keyId !== credentials.keyId ||
      cached.teamId !== credentials.teamId ||
      at - cached.issuedAt >= JWT_LIFETIME_MS
    ) {
      cached = {
        keyId: credentials.keyId,
        teamId: credentials.teamId,
        issuedAt: at,
        jwt: signApnsJwt(credentials, at),
      };
    }
    return cached.jwt;
  };
}

const REQUEST_TIMEOUT_MS = 10000;
const SESSION_IDLE_MS = 60000;

function reasonOf(body: string): string | null {
  if (body.length === 0) return null;
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === "object" && parsed !== null && "reason" in parsed &&
    typeof parsed.reason === "string" ?
    parsed.reason :
    null;
}

export function http2ApnsTransport(credentials: () => ApnsCredentials): ApnsTransport {
  const jwt = apnsJwtCache();
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (host: string): ClientHttp2Session => {
    const open = sessions.get(host);
    if (open !== undefined && !open.closed && !open.destroyed) return open;
    const created = connect(`https://${host}`);
    const forget = () => {
      if (sessions.get(host) === created) sessions.delete(host);
    };
    // A session-level error also fails every open stream, which rejects its
    // send below; the listener only keeps it from crashing the instance.
    created.on("error", (error) => {
      logger.warn("liveactivity.apns_session", {host, message: error.message});
      forget();
    });
    created.on("close", forget);
    created.setTimeout(SESSION_IDLE_MS, () => created.close());
    sessions.set(host, created);
    return created;
  };
  return (push) => new Promise<ApnsResult>((resolve, reject) => {
    const stream = session(APNS_HOSTS[push.environment]).request({
      ":method": "POST",
      ":path": `/3/device/${push.token}`,
      "authorization": `bearer ${jwt(credentials())}`,
      "apns-push-type": "liveactivity",
      "apns-topic": APNS_TOPIC,
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let status = 0;
    const chunks: Buffer[] = [];
    stream.setTimeout(REQUEST_TIMEOUT_MS, () => stream.close(constants.NGHTTP2_CANCEL));
    stream.on("response", (headers) => {
      status = Number(headers[":status"]);
    });
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve({status, reason: reasonOf(Buffer.concat(chunks).toString("utf8"))}));
    stream.on("error", reject);
    stream.on("close", () => reject(new Error(`APNs stream closed (${push.kind}, status ${status}).`)));
    stream.end(JSON.stringify(push.payload));
  });
}

// Emulator runs must never reach Apple: every push is logged and accepted.
export const emulatorApnsTransport: ApnsTransport = async (push) => {
  logger.info("liveactivity.emulator_push", {kind: push.kind, environment: push.environment});
  return {status: 200, reason: null};
};
