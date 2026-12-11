import {
  decodeTimeTrackingRequest,
  isOperationId,
  wireRecord,
  wireTime,
} from "./time-tracking-api.ts";
import type { TimeTrackingWrite } from "./time-tracking-api.ts";

export type Provider = "none" | "toggl" | "threeggle";
export type Connection =
  | { provider: "none"; revision: string }
  | {
      provider: "toggl";
      revision: string;
      accountId: string;
      workspaceId: number;
      projectId: number;
    }
  | {
      provider: "threeggle";
      revision: string;
      serviceId: string;
      accountId: string;
      projectId: string;
    };
export type RemoteReference =
  | { provider: "toggl"; entryId: number }
  | { provider: "threeggle"; entryKey: string };
export type TimerV2 = {
  version: 2;
  timerId: string;
  operationId: string;
  connection: Connection;
  state: "local" | "starting" | "remote" | "stopping" | "outcome-unknown";
  start: string;
  claimedAt: number;
  remote: RemoteReference | null;
  queueId: string | null;
  errorCode: string | null;
};
// Released clients (66e0232) decode a timer, a queue row and the timer
// controls with an exact key list, so clock offsets never go on those
// documents. A local timer's start offset lives beside it on the book
// (activeTimerClock), which those clients read leniently, and a stop's
// offsets on its acknowledgement (timerOperations), which they read only
// for its intent. tests/released-client-compat.test.ts holds that line.
//
// A local timer's start is stamped by the device that started it, which
// need not be the one that stops it. startClockOffset is the server clock
// minus that device's clock as the device estimated it when it started the
// timer (timerClock.ts), and installId names that device's install, so the
// same install can reuse it when it stops without a fresh measurement.
// Absent when the start had no measurement, on remote timers (their start
// is the provider's) and from older clients.
export type TimerStartClock = {
  timerId: string;
  startClockOffset: number;
  installId: string;
};
// A stop's clocks, kept on its acknowledgement: clockOffset is the server
// clock minus the stopping device's clock, startClockOffset the stopped
// timer's (TimerStartClock). Null when unknown, and on operations from
// older clients and on reviewed replacements, whose times are the reader's.
export type StopClock = {
  clockOffset: number | null;
  startClockOffset: number | null;
};
export const NO_CLOCK: StopClock = { clockOffset: null, startClockOffset: null };
export type ClaimV2 =
  | {
      version: 2;
      state: "idle";
      cleared: { bookId: string; timerId: string; operationId: string } | null;
    }
  | { version: 2; state: "active"; bookId: string; timer: TimerV2 };
export type TimerIntent = {
  version: 2;
  operationId: string;
  timerId: string;
  bookId: string;
  connection: Connection;
  action: "start" | "stop" | "clear";
  start: string;
  end: string | null;
  description: string;
  remote: RemoteReference | null;
};
export type PreparedRequest =
  | { provider: "threeggle"; request: TimeTrackingWrite }
  | {
      provider: "toggl";
      action: "start" | "stop" | "stop_now" | "create_interval";
      start: string;
      end: string | null;
      description: string;
      entryId: number | null;
    };
export type QueueV2 = {
  version: 2;
  intent: TimerIntent;
  status:
    | "pending"
    | "processing"
    | "paused"
    | "terminal"
    | "synced"
    | "outcome-unknown";
  createdAt: number;
  attempts: number;
  claimedAt: number | null;
  retryAt: number | null;
  prepared: PreparedRequest | null;
  errorCode: string | null;
  successorId: string | null;
  resolution: "remote_outcome_checked" | null;
  rowCounted: boolean;
};
export type OperationAck = {
  version: 2;
  operationId: string;
  timerId: string;
  bookId: string;
  action: TimerIntent["action"];
  acceptedAt: number;
};
export type TimerControls = { threeggleEnabled: boolean };

export type TimerInterval = { start: string; end: string };

// A device clock this close to the server's is taken as it is: an offset
// measured on a call also holds the call's transit and a cold boot.
export const CLOCK_TOLERANCE_MS = 15_000;
// What to add to a device-stamped time to put it on the server's clock.
export function clockCorrection(offset: number | null): number {
  return offset !== null && Math.abs(offset) > CLOCK_TOLERANCE_MS ? offset : 0;
}
export function decodeClockOffset(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    fail("clock offset");
  return value;
}
// A timer's start on the server's clock, in ms. A remote timer's start is
// the provider's own and is never shifted. A local timer's start was stamped
// by the device that started it, so it is corrected by that device's offset
// (startOffset); when that is unknown, by `fallback`, the offset of the
// device reading or stopping it now. The two are usually the same device,
// and timers from before startOffset existed keep that behaviour.
export function correctedStart(
  timer: { start: string; remote: RemoteReference | null },
  startOffset: number | null,
  fallback: number | null,
): number {
  return (
    Date.parse(timer.start) +
    (timer.remote === null ? clockCorrection(startOffset ?? fallback) : 0)
  );
}
// A stop's device-stamped times on the server's clock, in ms. Its end is
// the stopping device's tap, corrected by that device's offset (offset).
// Its start is corrected by correctedStart.
export function correctedStop(
  intent: TimerIntent,
  offset: number | null,
  startOffset: number | null,
): { start: number; end: number } {
  if (intent.end === null) throw new Error("A stop requires an end.");
  return {
    start: correctedStart(intent, startOffset, offset),
    end: Date.parse(intent.end) + clockCorrection(offset),
  };
}
// This device's offset for stopping or showing a timer: its live
// measurement, or else, when this same install stamped the timer's start,
// the offset it measured then. That keeps both ends of a same-device
// interval on one clock after a reload or a sleep dropped the measurement
// (timerClock.ts keeps it in memory only). Another install's start offset
// says nothing about this device's clock.
export function deviceOffset(
  startClock: TimerStartClock | null,
  live: number | null,
  installId: string,
): number | null {
  if (live !== null) return live;
  return startClock !== null && startClock.installId === installId
    ? startClock.startClockOffset
    : null;
}
// How long a running timer has run, in ms, on the server's clock: `now` is
// this device's clock and `offset` this device's offset (deviceOffset).
export function runningElapsed(
  timer: TimerV2,
  startClock: TimerStartClock | null,
  now: number,
  offset: number | null,
): number {
  return (
    now +
    clockCorrection(offset) -
    correctedStart(timer, startClock?.startClockOffset ?? null, offset)
  );
}
// The book's activeTimerClock for its running timer, or null. A clock left
// by an earlier timer (released clients never clear it) is not this one's.
export function decodeTimerStartClock(
  value: unknown,
  timer: TimerV2 | null,
): TimerStartClock | null {
  if (value === undefined || value === null) return null;
  const d = record(
    value,
    ["timerId", "startClockOffset", "installId"],
    "timer start clock",
  );
  const startClockOffset = decodeClockOffset(d.startClockOffset);
  if (startClockOffset === null) fail("timer start clock");
  const clock = {
    timerId: id(d.timerId),
    startClockOffset,
    installId: id(d.installId),
  };
  return timer !== null &&
    timer.remote === null &&
    timer.timerId === clock.timerId
    ? clock
    : null;
}
// A stop's clocks from its acknowledgement document. Every queued operation
// has one (the rules create both together), so a missing one is a bug.
export function decodeStopClock(ack: unknown): StopClock {
  if (!wireRecord(ack)) fail("operation acknowledgement");
  return {
    clockOffset:
      ack.clockOffset === undefined ? null : decodeClockOffset(ack.clockOffset),
    startClockOffset:
      ack.startClockOffset === undefined
        ? null
        : decodeClockOffset(ack.startClockOffset),
  };
}
// The acknowledgement keys for a stop's clocks: an unknown one is left out.
export function stopClockFields(
  clock: StopClock,
): { clockOffset?: number; startClockOffset?: number } {
  return {
    ...(clock.clockOffset === null ? {} : { clockOffset: clock.clockOffset }),
    ...(clock.startClockOffset === null
      ? {}
      : { startClockOffset: clock.startClockOffset }),
  };
}
export function decodeTimerInterval(value: unknown): TimerInterval {
  const interval = record(value, ["start", "end"], "confirmed timer interval");
  const start = iso(interval.start),
    end = iso(interval.end);
  if (Date.parse(end) < Date.parse(start)) fail("confirmed timer interval");
  return { start, end };
}

function fail(label: string): never {
  throw new TypeError(`Invalid ${label}.`);
}
function record(
  value: unknown,
  names: string[],
  label: string,
): Record<string, unknown> {
  if (
    !wireRecord(value) ||
    Object.keys(value).length !== names.length ||
    names.some((name) => !Object.hasOwn(value, name))
  )
    fail(label);
  return value;
}
function text(value: unknown, label: string, max = 500): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > max ||
    value.includes("\u0000")
  )
    fail(label);
  return value;
}
function id(value: unknown): string {
  if (!isOperationId(value)) fail("operation id");
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    fail("integer");
  return value;
}
function millis(value: unknown): number {
  if (!wireTime(value)) fail("timestamp");
  return value;
}
function iso(value: unknown): string {
  const result = text(value, "ISO timestamp", 40);
  if (
    !Number.isFinite(Date.parse(result)) ||
    new Date(result).toISOString() !== result
  )
    fail("ISO timestamp");
  return result;
}
export function decodeConnection(value: unknown): Connection {
  if (!wireRecord(value)) fail("connection");
  const revision = text(value.revision, "connection revision", 100);
  if (value.provider === "none") {
    record(value, ["provider", "revision"], "connection");
    return { provider: "none", revision };
  }
  if (value.provider === "toggl") {
    record(
      value,
      ["provider", "revision", "accountId", "workspaceId", "projectId"],
      "connection",
    );
    return {
      provider: "toggl",
      revision,
      accountId: text(value.accountId, "account id"),
      workspaceId: positive(value.workspaceId),
      projectId: positive(value.projectId),
    };
  }
  if (value.provider === "threeggle") {
    record(
      value,
      ["provider", "revision", "serviceId", "accountId", "projectId"],
      "connection",
    );
    return {
      provider: "threeggle",
      revision,
      serviceId: text(value.serviceId, "service id"),
      accountId: text(value.accountId, "account id"),
      projectId: text(value.projectId, "project id"),
    };
  }
  return fail("provider");
}
export function effectiveConnection(user: unknown): Connection {
  if (!wireRecord(user)) fail("user");
  if (user.timeTracking !== undefined)
    return decodeConnection(user.timeTracking);
  if (wireRecord(user.toggl))
    return {
      provider: "toggl",
      revision: "legacy",
      accountId: "legacy",
      workspaceId: positive(user.toggl.workspaceId),
      projectId: positive(user.toggl.projectId),
    };
  return { provider: "none", revision: "legacy" };
}
export function decodeRemote(value: unknown): RemoteReference | null {
  if (value === null) return null;
  if (!wireRecord(value)) fail("remote reference");
  if (value.provider === "toggl") {
    record(value, ["provider", "entryId"], "remote reference");
    return { provider: "toggl", entryId: positive(value.entryId) };
  }
  if (value.provider === "threeggle") {
    record(value, ["provider", "entryKey"], "remote reference");
    return {
      provider: "threeggle",
      entryKey: text(value.entryKey, "entry key"),
    };
  }
  return fail("remote reference");
}
export function decodeTimerV2(value: unknown): TimerV2 {
  const d = record(
    value,
    [
      "version",
      "timerId",
      "operationId",
      "connection",
      "state",
      "start",
      "claimedAt",
      "remote",
      "queueId",
      "errorCode",
    ],
    "v2 timer",
  );
  if (
    d.version !== 2 ||
    (d.state !== "local" &&
      d.state !== "remote" &&
      d.state !== "starting" &&
      d.state !== "stopping" &&
      d.state !== "outcome-unknown")
  )
    fail("v2 timer");
  const connection = decodeConnection(d.connection),
    remote = decodeRemote(d.remote);
  if (remote !== null && remote.provider !== connection.provider)
    fail("timer provider");
  if ((d.state === "remote" || d.state === "stopping") && remote === null)
    fail("remote timer");
  if (d.state === "local" && remote !== null) fail("local timer");
  const queueId = d.queueId === null ? null : id(d.queueId);
  if (d.state === "stopping" && queueId === null) fail("stopping timer");
  return {
    version: 2,
    timerId: id(d.timerId),
    operationId: id(d.operationId),
    connection,
    state: d.state,
    start: iso(d.start),
    claimedAt: millis(d.claimedAt),
    remote,
    queueId,
    errorCode:
      d.errorCode === null ? null : text(d.errorCode, "error code", 100),
  };
}
export function decodeClaimV2(value: unknown): ClaimV2 {
  if (!wireRecord(value) || value.version !== 2) fail("v2 claim");
  if (value.state === "idle") {
    record(value, ["version", "state", "cleared"], "v2 idle claim");
    if (value.cleared === null)
      return { version: 2, state: "idle", cleared: null };
    const c = record(
      value.cleared,
      ["bookId", "timerId", "operationId"],
      "cleared timer",
    );
    return {
      version: 2,
      state: "idle",
      cleared: {
        bookId: text(c.bookId, "book id"),
        timerId: id(c.timerId),
        operationId: id(c.operationId),
      },
    };
  }
  record(value, ["version", "state", "bookId", "timer"], "v2 active claim");
  if (value.state !== "active") fail("v2 claim state");
  return {
    version: 2,
    state: "active",
    bookId: text(value.bookId, "book id"),
    timer: decodeTimerV2(value.timer),
  };
}
export function claimV2(bookId: string, timer: TimerV2): ClaimV2 {
  return { version: 2, state: "active", bookId, timer };
}
export function idleV2(bookId: string, timer: TimerV2): ClaimV2 {
  return {
    version: 2,
    state: "idle",
    cleared: { bookId, timerId: timer.timerId, operationId: timer.operationId },
  };
}
export function decodeTimerIntent(value: unknown): TimerIntent {
  const d = record(
    value,
    [
      "version",
      "operationId",
      "timerId",
      "bookId",
      "connection",
      "action",
      "start",
      "end",
      "description",
      "remote",
    ],
    "timer intent",
  );
  if (
    d.version !== 2 ||
    (d.action !== "start" && d.action !== "stop" && d.action !== "clear")
  )
    fail("timer intent action");
  const connection = decodeConnection(d.connection),
    remote = decodeRemote(d.remote);
  if (remote !== null && remote.provider !== connection.provider)
    fail("intent provider");
  const start = iso(d.start),
    end = d.end === null ? null : iso(d.end);
  if (d.action === "stop" && end === null) fail("stop interval");
  if (d.action === "start" && end !== null) fail("start end");
  return {
    version: 2,
    operationId: id(d.operationId),
    timerId: id(d.timerId),
    bookId: text(d.bookId, "book id"),
    connection,
    action: d.action,
    start,
    end,
    description: text(d.description, "description", 2000),
    remote,
  };
}
export function decodePrepared(value: unknown): PreparedRequest | null {
  if (value === null) return null;
  if (!wireRecord(value)) fail("prepared request");
  if (value.provider === "threeggle") {
    record(value, ["provider", "request"], "prepared request");
    const request = decodeTimeTrackingRequest(value.request);
    if (
      !request ||
      (request.action !== "start" &&
        request.action !== "stop" &&
        request.action !== "create_interval")
    )
      fail("prepared write");
    return { provider: "threeggle", request };
  }
  record(
    value,
    ["provider", "action", "start", "end", "description", "entryId"],
    "prepared request",
  );
  if (
    value.provider !== "toggl" ||
    (value.action !== "start" &&
      value.action !== "stop" &&
      value.action !== "stop_now" &&
      value.action !== "create_interval")
  )
    fail("prepared Toggl request");
  return {
    provider: "toggl",
    action: value.action,
    start: iso(value.start),
    end: value.end === null ? null : iso(value.end),
    description: text(value.description, "description", 2000),
    entryId: value.entryId === null ? null : positive(value.entryId),
  };
}
export function decodeQueueV2(value: unknown): QueueV2 {
  const d = record(
    value,
    [
      "version",
      "intent",
      "status",
      "createdAt",
      "attempts",
      "claimedAt",
      "retryAt",
      "prepared",
      "errorCode",
      "successorId",
      "resolution",
      "rowCounted",
    ],
    "v2 queue",
  );
  if (
    d.version !== 2 ||
    (d.status !== "pending" &&
      d.status !== "processing" &&
      d.status !== "paused" &&
      d.status !== "terminal" &&
      d.status !== "synced" &&
      d.status !== "outcome-unknown")
  )
    fail("queue status");
  if (typeof d.rowCounted !== "boolean") fail("queue row count marker");
  if (d.resolution !== null && d.resolution !== "remote_outcome_checked")
    fail("queue resolution");
  if (
    typeof d.attempts !== "number" ||
    !Number.isSafeInteger(d.attempts) ||
    d.attempts < 0
  )
    fail("attempts");
  return {
    version: 2,
    intent: decodeTimerIntent(d.intent),
    status: d.status,
    createdAt: millis(d.createdAt),
    attempts: d.attempts,
    claimedAt: d.claimedAt === null ? null : millis(d.claimedAt),
    retryAt: d.retryAt === null ? null : millis(d.retryAt),
    prepared: decodePrepared(d.prepared),
    errorCode:
      d.errorCode === null ? null : text(d.errorCode, "error code", 100),
    successorId: d.successorId === null ? null : id(d.successorId),
    resolution: d.resolution,
    rowCounted: d.rowCounted,
  };
}
export function initialQueue(intent: TimerIntent, now: number): QueueV2 {
  return {
    version: 2,
    intent,
    status: "pending",
    createdAt: now,
    attempts: 0,
    claimedAt: null,
    retryAt: null,
    prepared: null,
    errorCode: null,
    successorId: null,
    resolution: null,
    rowCounted: false,
  };
}
export function operationAck(intent: TimerIntent, now: number): OperationAck {
  return {
    version: 2,
    operationId: intent.operationId,
    timerId: intent.timerId,
    bookId: intent.bookId,
    action: intent.action,
    acceptedAt: now,
  };
}
// configuration/timeTracking is the Threeggle kill switch: false refuses new
// Threeggle starts and connections, and a missing document means false. None
// and Toggl timers never depend on it. Production still stores
// timerWriteVersion, the retired v1/v2 writer switch: it is accepted with any
// value and ignored, until migrate-retire-timer-write-version.ts deletes it
// once every device runs a release with this decoder (the 66e0232 bundle
// requires the field).
export function decodeTimerControls(value: unknown): TimerControls {
  if (value === undefined) return { threeggleEnabled: false };
  const d = record(
    value,
    wireRecord(value) && Object.hasOwn(value, "timerWriteVersion")
      ? ["threeggleEnabled", "timerWriteVersion"]
      : ["threeggleEnabled"],
    "timer controls",
  );
  if (typeof d.threeggleEnabled !== "boolean") fail("timer controls");
  return { threeggleEnabled: d.threeggleEnabled };
}
// Why a new timer cannot start: "loading" while the controls are unknown
// (null; an empty offline cache is not an answer), "disabled" when the kill
// switch is off. Only a Threeggle start waits on the controls.
export function timerStartBlock(
  provider: Provider,
  controls: TimerControls | null,
): "loading" | "disabled" | null {
  if (provider !== "threeggle") return null;
  if (controls === null) return "loading";
  return controls.threeggleEnabled ? null : "disabled";
}
export function sameConnection(a: Connection, b: Connection): boolean {
  return (
    JSON.stringify(decodeConnection(a)) === JSON.stringify(decodeConnection(b))
  );
}
