import {Buffer} from "node:buffer";
import {createHash, randomBytes, timingSafeEqual} from "node:crypto";
import {Timestamp} from "firebase-admin/firestore";
import {
  DataDecodeError,
  decodeTimerClaim,
  isRecord,
} from "./decoders";
import type {DecodeFailure} from "./decoders";
import {decodeClaimV2} from "../../shared/timeTracking";
import {isOperationId} from "../../shared/time-tracking-api";

// The pure half of the iPhone Live Activity backend: which timer an account
// shows, the wire shapes the shell sends and the APNs payloads it receives.
// docs/ios-live-activity.md is the contract; every name and field here
// matches it exactly.

export const APNS_TOPIC = "com.ankile.booktracker.push-type.liveactivity";
export const ATTRIBUTES_TYPE = "ReadingActivityAttributes";
export const STALE_AFTER_MS = 8 * 60 * 60 * 1000;

export type Environment = "development" | "production";

const fail: DecodeFailure = (message: string): never => {
  throw new DataDecodeError(message);
};

// "Which timers show": only a v2 claim whose timer is running, or about to,
// drives the Live Activity. A v1 claim shows nothing, but it still has to be
// a claim: anything else on this path is a broken assumption, not a state.
// `undefined` is the deleted document (the trigger's before/after side).
const SHOWN_STATES: ReadonlySet<string> = new Set(["local", "starting", "remote"]);
export function shownTimerId(claim: unknown): string | null {
  if (claim === undefined) return null;
  if (isRecord(claim) && claim.version === 2) {
    const decoded = decodeClaimV2(claim);
    return decoded.state === "active" && SHOWN_STATES.has(decoded.timer.state) ?
      decoded.timer.timerId :
      null;
  }
  decodeTimerClaim(claim);
  return null;
}

// Whether the claim says this timer is over: cleared by the idle claim, or
// active in a state that is not shown. A timer the claim does not name is
// not over. The phone shows a timer it started before that write reaches
// the server and may report it first, and after an offline stop and start
// the claim can still name the timer before it.
export function timerEnded(claim: unknown, timerId: string): boolean {
  if (claim === undefined) return false;
  if (!(isRecord(claim) && claim.version === 2)) {
    decodeTimerClaim(claim);
    return false;
  }
  const decoded = decodeClaimV2(claim);
  if (decoded.state === "idle") return decoded.cleared?.timerId === timerId;
  return decoded.timer.timerId === timerId && !SHOWN_STATES.has(decoded.timer.state);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  return value;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) fail(`${label} contains unexpected field "${unexpected}".`);
}

function matching(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) fail(`Invalid ${label}.`);
  return value;
}

function uuid(value: unknown, label: string): string {
  if (!isOperationId(value)) fail(`Invalid ${label}.`);
  return value;
}

function environment(value: unknown): Environment {
  if (value !== "development" && value !== "production") fail("Invalid environment.");
  return value;
}

// Firebase Auth's generated uids are 28 alphanumerics; anything that could
// leave the document path is refused before it reaches Firestore.
const UID = /^[A-Za-z0-9_-]{1,128}$/;
// 32 random bytes, base64url without padding.
const SECRET = /^[A-Za-z0-9_-]{43}$/;
// APNs device and push-to-start tokens are hex; push-to-start tokens are
// longer than the classic 64 characters, so only a generous bound is fixed.
const TOKEN = /^[0-9a-fA-F]{16,512}$/;
const SECRET_HASH = /^[0-9a-f]{64}$/;
const MAX_TIMERS_PER_REPORT = 16;

export function decodeRegisterDeviceRequest(value: unknown): {deviceId: string} {
  const decoded = record(value, "registration request");
  exactKeys(decoded, ["deviceId"], "registration request");
  return {deviceId: uuid(decoded.deviceId, "device id")};
}

export interface ReportedActivity {
  timerId: string;
  updateToken: string | null;
}

export interface LiveActivityReport {
  uid: string;
  deviceId: string;
  secret: string;
  environment: Environment;
  pushToStartToken: string | null;
  activities: ReportedActivity[];
  ended: string[];
  unregister: boolean;
}

function timerList<T>(value: unknown, label: string, item: (_entry: unknown) => T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TIMERS_PER_REPORT) {
    fail(`${label} must be an array of at most ${MAX_TIMERS_PER_REPORT} entries.`);
  }
  return value.map(item);
}

// Strict: an unknown field, a wrong type or a duplicated timer id is a
// malformed body (400), never something to guess about.
export function decodeLiveActivityReport(value: unknown): LiveActivityReport {
  const decoded = record(value, "report");
  exactKeys(decoded, [
    "v", "uid", "deviceId", "secret", "environment",
    "pushToStartToken", "activities", "ended", "unregister",
  ], "report");
  if (decoded.v !== 1) fail("Report version must be 1.");
  if (decoded.unregister !== undefined && decoded.unregister !== true) {
    fail("unregister must be true when present.");
  }
  const activities = timerList(decoded.activities, "activities", (entry) => {
    const activity = record(entry, "activity");
    exactKeys(activity, ["timerId", "updateToken"], "activity");
    return {
      timerId: uuid(activity.timerId, "timer id"),
      updateToken: activity.updateToken === null ?
        null :
        matching(activity.updateToken, TOKEN, "update token"),
    };
  });
  const ended = timerList(decoded.ended, "ended", (entry) => uuid(entry, "timer id"));
  const ids = [...activities.map((activity) => activity.timerId), ...ended];
  if (new Set(ids).size !== ids.length) fail("A timer id appears twice in one report.");
  return {
    uid: matching(decoded.uid, UID, "uid"),
    deviceId: uuid(decoded.deviceId, "device id"),
    secret: matching(decoded.secret, SECRET, "secret"),
    environment: environment(decoded.environment),
    pushToStartToken: decoded.pushToStartToken === undefined ?
      null :
      matching(decoded.pushToStartToken, TOKEN, "push-to-start token"),
    activities,
    ended,
    unregister: decoded.unregister === true,
  };
}

export interface DeviceActivity {
  updateToken: string | null;
  reportedAt: Timestamp;
}

export interface DeviceRecord {
  secretHash: string;
  environment: Environment | null;
  pushToStartToken: string | null;
  activities: Record<string, DeviceActivity>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

function timestamp(value: unknown, label: string): Timestamp {
  if (!(value instanceof Timestamp)) fail(`${label} must be a Firestore timestamp.`);
  return value;
}

// The device record is written only by this backend, so a record that does
// not decode is a bug to crash on.
export function decodeDeviceRecord(value: unknown): DeviceRecord {
  const decoded = record(value, "device record");
  exactKeys(decoded, [
    "secretHash", "environment", "pushToStartToken", "activities", "createdAt", "updatedAt",
  ], "device record");
  const activities: Record<string, DeviceActivity> = {};
  for (const [timerId, entry] of Object.entries(record(decoded.activities, "activities"))) {
    const activity = record(entry, "device activity");
    exactKeys(activity, ["updateToken", "reportedAt"], "device activity");
    activities[uuid(timerId, "timer id")] = {
      updateToken: activity.updateToken === null ?
        null :
        matching(activity.updateToken, TOKEN, "update token"),
      reportedAt: timestamp(activity.reportedAt, "reportedAt"),
    };
  }
  return {
    secretHash: matching(decoded.secretHash, SECRET_HASH, "secret hash"),
    environment: decoded.environment === null ? null : environment(decoded.environment),
    pushToStartToken: decoded.pushToStartToken === null ?
      null :
      matching(decoded.pushToStartToken, TOKEN, "push-to-start token"),
    activities,
    createdAt: timestamp(decoded.createdAt, "createdAt"),
    updatedAt: timestamp(decoded.updatedAt, "updatedAt"),
  };
}

export interface BookForActivity {
  title: string;
  currentPage: number;
  pageCount: number;
}

function integer(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    fail(`${label} must be an integer of at least ${minimum}.`);
  }
  return value;
}

// Only the three fields the activity shows; the rest of the book is not
// this module's to judge.
export function decodeBookForActivity(value: unknown): BookForActivity {
  const decoded = record(value, "book");
  if (typeof decoded.title !== "string" || decoded.title.length === 0) {
    fail("Book title must be a non-empty string.");
  }
  return {
    title: decoded.title,
    currentPage: integer(decoded.currentPage, "currentPage", 0),
    pageCount: integer(decoded.pageCount, "pageCount", 1),
  };
}

export function newDeviceSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function hashDeviceSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

// Both sides are SHA-256 digests, so the comparison always runs on 32
// bytes and leaks nothing about where a guess first differs.
export function deviceSecretMatches(secret: string, secretHash: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(secret, "utf8").digest(),
    Buffer.from(matching(secretHash, SECRET_HASH, "secret hash"), "hex"),
  );
}

export interface ActivityAttributes {
  timerId: string;
  bookId: string;
  title: string;
  currentPage: number;
  pageCount: number;
  startedAtMs: number;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

export function startPayload(attributes: ActivityAttributes, nowMs: number) {
  return {
    aps: {
      "timestamp": seconds(nowMs),
      "event": "start",
      "attributes-type": ATTRIBUTES_TYPE,
      "attributes": {
        timerId: attributes.timerId,
        bookId: attributes.bookId,
        title: attributes.title,
        currentPage: attributes.currentPage,
        pageCount: attributes.pageCount,
        startedAtMs: attributes.startedAtMs,
      },
      "content-state": {phase: "running", stoppedAtMs: null},
      "stale-date": seconds(attributes.startedAtMs + STALE_AFTER_MS),
      "alert": {title: attributes.title, body: "Reading timer started"},
      // Without this a push-started activity never gets an update token
      // (iOS 18+), so no later push could end it.
      "input-push-token": 1,
    },
  };
}

export function endPayload(stoppedAtMs: number, nowMs: number) {
  return {
    aps: {
      "timestamp": seconds(nowMs),
      "event": "end",
      "content-state": {phase: "stopped", stoppedAtMs},
      "dismissal-date": seconds(nowMs),
    },
  };
}
