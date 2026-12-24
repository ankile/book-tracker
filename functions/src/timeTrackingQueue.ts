import { clearTimeout, setTimeout } from "node:timers";
import { logger } from "firebase-functions/logger";
import { logIssue } from "./logging";
import { phaseTimer, takeColdStart } from "./phaseTiming";
import { wireRecord } from "../../shared/time-tracking-api";
import { getFirestore } from "firebase-admin/firestore";
import type {
  DocumentReference,
  DocumentSnapshot,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v1/https";
import { assertLiveAccount } from "./callerGuards";
import {
  assertConnectionSnapshot,
  timerCredential,
} from "./timeTrackingConnections";
import { threeggleRequest } from "./threeggleTransport";
import { togglFetch } from "./togglTransport";
import {
  decodeStartedTogglEntry,
  decodeCreatedTogglEntryId,
  decodeTogglTimerEntry,
} from "./decoders";
import {
  sameConnection,
  effectiveConnection,
  claimV2,
  correctedStop,
  decodeTimerIntent,
  decodeClaimV2,
  decodeQueueV2,
  decodeStopClock,
  decodeTimerControls,
  decodeTimerStartClock,
  decodeTimerV2,
  idleV2,
  initialQueue,
  NO_CLOCK,
  operationAck,
  stopClockFields,
} from "../../shared/timeTracking";
import type {
  PreparedRequest,
  QueueV2,
  RemoteReference,
  StopClock,
  TimerStartClock,
  TimerIntent,
  TimerV2,
  TimerInterval,
} from "../../shared/timeTracking";
import type {
  TimeTrackingHttpResult,
  TimeTrackingWriteResponse,
  TimeTrackingResponse,
} from "../../shared/time-tracking-api";

const db = getFirestore();
const LEASE_MS = 180000;
const MAX_ATTEMPTS = 10;
function paths(uid: string) {
  return {
    user: db.doc(`users/${uid}`),
    claim: db.doc(`users/${uid}/timerLifecycle/current`),
    queues: db.collection(`users/${uid}/timeTrackingQueue`),
    acks: db.collection(`users/${uid}/timerOperations`),
    results: db.collection(`users/${uid}/timeTrackingResults`),
  };
}
// Claims one delivery attempt for a queue row; the caller writes `next` in
// its transaction. A row out of attempts is paused instead. There is no
// per-user hourly quota here any more: the callables require a verified
// account and App Check, the owner is the only active user, and the
// attempt cap plus maxInstances already bound what one row can cost.
// rowCounted is kept true on every claim only because the stored row
// shape (shared/timeTracking.ts, the rules) still carries it.
function claimRow(row: QueueV2): { next: QueueV2; claimed: boolean } {
  if (row.attempts >= MAX_ATTEMPTS)
    return {
      claimed: false,
      next: {
        ...row,
        rowCounted: true,
        status: "paused",
        errorCode: "retry_limit",
      },
    };
  return {
    claimed: true,
    next: {
      ...row,
      rowCounted: true,
      status: "processing",
      attempts: row.attempts + 1,
      claimedAt: Date.now(),
      retryAt: null,
      errorCode: null,
    },
  };
}
// Resolves with the row once no live worker holds it: it is no longer
// processing, or its lease has run out (then a claim transaction may take
// it over). A snapshot listener, not polling, so the usual one-second wait
// for an inline callable costs one read. The expiry is armed from the
// caller's claimedAt before subscribing, so a listen stream that never
// delivers still releases the wait when the lease ends; that release then
// reads the row once instead.
export function leaseReleased(
  ref: DocumentReference,
  claimedAt: number,
): Promise<DocumentSnapshot> {
  return new Promise((resolve, reject) => {
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let latest: DocumentSnapshot | undefined;
    let unsubscribe: (() => void) | undefined;
    const release = (snap: DocumentSnapshot) => {
      clearTimeout(expiry);
      unsubscribe?.();
      resolve(snap);
    };
    // One second past the lease, so the claim's strict expiry test passes.
    const arm = (claimed: number) => {
      clearTimeout(expiry);
      expiry = setTimeout(
        () => {
          if (latest) return release(latest);
          unsubscribe?.();
          ref.get().then(resolve, reject);
        },
        claimed + LEASE_MS - Date.now() + 1000,
      );
    };
    arm(claimedAt);
    unsubscribe = ref.onSnapshot(
      (snap) => {
        latest = snap;
        const current: unknown = snap.get("claimedAt");
        if (
          snap.exists &&
          snap.get("status") === "processing" &&
          typeof current === "number" &&
          current + LEASE_MS > Date.now()
        )
          arm(current);
        else release(snap);
      },
      (error) => {
        clearTimeout(expiry);
        reject(error);
      },
    );
  });
}

// A call's clock as the accept callable trusts it (timeTracking.ts): server
// clock minus the device clock (null from a client that sends no sentAt),
// and the calling install.
export type RequestClock = { offset: number | null; installId: string | null };
export const NO_REQUEST_CLOCK: RequestClock = { offset: null, installId: null };
// A claimed row, with the clocks its device times are corrected by.
export type ClaimedRow = { item: QueueV2; clock: StopClock };

// Accepting a remote operation also claims its first delivery in the same
// transaction. The callable then delivers it inline, and the queue trigger
// sees a leased row instead of racing the callable for a pending one.
// A stop's acknowledgement keeps the clocks of the delivery that created it
// (StopClock): a replay of an accepted operation changes nothing, and every
// later delivery of the row (retry, sweep, lease takeover) corrects the
// device's times by them. A local start keeps its device's offset beside the
// timer on the book (activeTimerClock), for whichever device stops it.
export async function acceptTimerIntent(
  uid: string,
  submitted: TimerIntent,
  expectedRunning: { key: string; version: string } | null,
  requestClock: RequestClock,
): Promise<ClaimedRow | null> {
  const clockOffset = requestClock.offset;
  const intent = decodeTimerIntent(submitted);
  const p = paths(uid),
    book = db.doc(`users/${uid}/books/${intent.bookId}`);
  return db.runTransaction(async (tx) => {
    // One getAll: a lazily started transaction sends its first read alone
    // and queues the rest behind it, so parallel tx.get calls cost two
    // read round trips before the commit. Stops never consult the start
    // kill switch, so omit configuration/timeTracking on the stop path.
    const needsControls = intent.action === "start";
    const snaps = needsControls
      ? await tx.getAll(
          p.acks.doc(intent.operationId),
          book,
          p.claim,
          db.doc("configuration/timeTracking"),
          p.user,
        )
      : await tx.getAll(
          p.acks.doc(intent.operationId),
          book,
          p.claim,
          p.user,
        );
    const ack = snaps[0];
    const bookSnap = snaps[1];
    const claimSnap = snaps[2];
    const controlsSnap = needsControls ? snaps[3] : null;
    const user = needsControls ? snaps[4] : snaps[3];
    assertLiveAccount(user.exists, user.get("deletedAt"));
    if (ack.exists) {
      if (
        JSON.stringify(decodeTimerIntent(ack.get("intent"))) !==
        JSON.stringify(intent)
      )
        throw new HttpsError(
          "already-exists",
          "An operation ID cannot identify different timer actions.",
        );
      return null;
    }
    if (!sameConnection(effectiveConnection(user.data()), intent.connection))
      throw new HttpsError(
        "failed-precondition",
        "The time tracking connection changed. Reload before continuing.",
      );
    if (!bookSnap.exists) throw new HttpsError("not-found", "Book not found.");
    const controls = controlsSnap === null ? null : decodeTimerControls(controlsSnap.data());
    const now = Date.now();
    let queue: QueueV2 | null = null;
    let stopClock: StopClock = NO_CLOCK;
    if (intent.action === "start") {
      if (
        intent.connection.provider === "threeggle" &&
        !controls?.threeggleEnabled
      )
        throw new HttpsError(
          "failed-precondition",
          "New timers are temporarily unavailable for this connection.",
        );
      if (
        !claimSnap.exists ||
        claimSnap.get("state") !== "idle" ||
        bookSnap.get("activeTimer")
      )
        throw new HttpsError(
          "failed-precondition",
          "A timer is already running or awaiting recovery.",
        );
      const local = intent.connection.provider === "none";
      const timer: TimerV2 = {
        version: 2,
        timerId: intent.timerId,
        operationId: intent.operationId,
        connection: intent.connection,
        state: local ? "local" : "starting",
        start: intent.start,
        claimedAt: now,
        remote: null,
        queueId: local ? null : intent.operationId,
        errorCode: null,
      };
      // A local timer's start is this device's tap: whichever device stops
      // it corrects that start by this device's offset. A remote start
      // begins at the server's clock and keeps none.
      const startClock: TimerStartClock | null =
        local && clockOffset !== null && requestClock.installId !== null
          ? {
              timerId: intent.timerId,
              startClockOffset: clockOffset,
              installId: requestClock.installId,
            }
          : null;
      if (!local) {
        // A remote start begins at the server's clock, never the device's.
        queue = initialQueue(intent, now);
        const start = new Date(now).toISOString();
        if (intent.connection.provider === "threeggle")
          queue.prepared = {
            provider: "threeggle",
            request: {
              client: "book-tracker",
              action: "start",
              requestId: intent.operationId,
              description: intent.description,
              projectId: intent.connection.projectId,
              startTime: now,
              expectedRunning,
            },
          };
        else
          queue.prepared = {
            provider: "toggl",
            action: "start",
            start,
            end: null,
            description: intent.description,
            entryId: null,
          };
      }
      tx.update(book, { activeTimer: timer, activeTimerClock: startClock });
      tx.set(p.claim, claimV2(intent.bookId, timer));
    } else {
      const current = decodeTimerV2(bookSnap.get("activeTimer"));
      const claim = decodeClaimV2(claimSnap.data());
      if (
        claim.state !== "active" ||
        claim.bookId !== intent.bookId ||
        JSON.stringify(claim.timer) !== JSON.stringify(current) ||
        current.timerId !== intent.timerId ||
        current.start !== intent.start ||
        JSON.stringify(current.remote) !== JSON.stringify(intent.remote)
      )
        throw new HttpsError(
          "failed-precondition",
          "This timer has changed. Reload before continuing.",
        );
      if (intent.action === "clear")
        throw new HttpsError(
          "failed-precondition",
          "Use the reviewed recovery action to clear a timer.",
        );
      if (current.state !== "local" && current.state !== "remote")
        throw new HttpsError(
          "failed-precondition",
          "Resolve this timer before stopping it.",
        );
      // The start may have been stamped by another device's clock: the
      // acknowledgement keeps that device's offset for it.
      stopClock = {
        clockOffset,
        startClockOffset:
          decodeTimerStartClock(bookSnap.get("activeTimerClock"), current)
            ?.startClockOffset ?? null,
      };
      if (intent.connection.provider !== "none")
        queue = initialQueue(intent, now);
      // The tap on the server's clock. Callable stops happen online. Offline
      // batches retain their recorded end, corrected the same way in prepare.
      const stopped = correctedStop(
        intent,
        stopClock.clockOffset,
        stopClock.startClockOffset,
      );
      if (
        queue &&
        intent.connection.provider === "toggl" &&
        intent.remote?.provider === "toggl"
      )
        queue.prepared = {
          provider: "toggl",
          action: "stop_now",
          start: intent.start,
          end: new Date(stopped.end).toISOString(),
          description: intent.description,
          entryId: intent.remote.entryId,
        };
      // An online stop ends now, so it targets the entry directly. Threeggle
      // still refuses a missing target or an end before its current start,
      // and returns already_stopped for a completed one.
      if (
        queue &&
        intent.end !== null &&
        intent.connection.provider === "threeggle" &&
        intent.remote?.provider === "threeggle"
      )
        queue.prepared = {
          provider: "threeggle",
          request: {
            client: "book-tracker",
            action: "stop",
            requestId: intent.operationId,
            entryKey: intent.remote.entryKey,
            endTime: Math.min(stopped.end, now),
          },
        };
      if (current.remote !== null) {
        const stopping: TimerV2 = {
          ...current,
          state: "stopping",
          operationId: intent.operationId,
          queueId: intent.operationId,
          errorCode: null,
        };
        tx.update(book, { activeTimer: stopping });
        tx.set(p.claim, claimV2(intent.bookId, stopping));
      } else {
        tx.update(book, { activeTimer: null, activeTimerClock: null });
        tx.set(
          p.claim,
          idleV2(intent.bookId, {
            ...current,
            operationId: intent.operationId,
          }),
        );
      }
    }
    tx.create(p.acks.doc(intent.operationId), {
      ...operationAck(intent, now),
      intent,
      ...stopClockFields(stopClock),
    });
    if (queue === null) return null;
    const { next, claimed } = claimRow(queue);
    tx.create(p.queues.doc(intent.operationId), next);
    return claimed ? { item: next, clock: stopClock } : null;
  });
}

export type InlineDelivery = {
  status: QueueV2["status"];
  response?: TimeTrackingWriteResponse;
  interval?: TimerInterval;
};

// The accept callable's path: accept, then deliver the claimed row inline.
// The credential read only names the submitted revision; acceptance verifies
// that revision is the active connection before the token is used.
// Logs `timetracking.accept_timing`: the accept transaction and credential
// read run in parallel, so they are spans inside the `accept` phase, and
// `deliver` is the inline delivery.
export async function acceptAndDeliver(
  uid: string,
  intent: TimerIntent,
  expectedRunning: { key: string; version: string } | null,
  clock: RequestClock,
  coldStart = takeColdStart(),
): Promise<InlineDelivery | null> {
  const timing = phaseTimer("timetracking.accept_timing", coldStart);
  const [claimed, token] = await Promise.all([
    timing.span(
      "transaction",
      acceptTimerIntent(uid, intent, expectedRunning, clock),
    ),
    timing.span("credential", timerCredential(uid, intent.connection)),
  ]);
  timing.mark("accept");
  const delivery =
    intent.connection.provider !== "none"
      ? await processTimerQueue(
          uid,
          intent.operationId,
          claimed === null ? undefined : { ...claimed, token },
          coldStart,
        )
      : null;
  timing.mark("deliver");
  timing.log({ operationId: intent.operationId, action: intent.action });
  return delivery;
}

type Outcome = {
  status: QueueV2["status"];
  code: string | null;
  retryAt?: number;
  remote?: RemoteReference;
  start?: string;
  response?: TimeTrackingWriteResponse;
  interval?: TimerInterval;
  observation?: TimeTrackingResponse;
};
function failureOutcome(result: TimeTrackingHttpResult): Outcome {
  if (result.response.ok) throw new Error("Expected a Threeggle failure.");
  const code = result.response.error.code;
  const paused = result.status === 401 || result.status === 403;
  const retry = result.status === 429 || result.status >= 500;
  return {
    status: paused ? "paused" : retry ? "pending" : "terminal",
    code,
    retryAt: retry ? Date.now() + (result.retryAfter ?? 30) * 1000 : undefined,
    response: result.response,
  };
}
function writeOutcome(result: TimeTrackingHttpResult): Outcome {
  if (!result.response.ok) return failureOutcome(result);
  if (!("disposition" in result.response.result))
    throw new Error("Threeggle did not return a write result.");
  return {
    status: "synced",
    code: null,
    remote: {
      provider: "threeggle",
      entryKey: result.response.result.entry.key,
    },
    start: new Date(result.response.result.entry.startTime).toISOString(),
    response: { ...result.response, result: result.response.result },
    ...(result.response.result.entry.endTime === null
      ? {}
      : {
          interval: {
            start: new Date(
              result.response.result.entry.startTime,
            ).toISOString(),
            end: new Date(result.response.result.entry.endTime).toISOString(),
          },
        }),
  };
}
// A local timer's interval on the server's clock (correctedStop), moved
// back whole if it still ends in the future, so its duration is kept.
function normalizedInterval(
  stopped: { start: number; end: number },
  now: number,
): { start: string; end: string } {
  const { start: originalStart, end: originalEnd } = stopped;
  const shift = Math.max(0, originalEnd - now);
  return {
    start: new Date(originalStart - shift).toISOString(),
    end: new Date(originalEnd - shift).toISOString(),
  };
}
async function prepare(
  item: QueueV2,
  clock: StopClock,
  token: string,
): Promise<PreparedRequest | Outcome> {
  if (item.prepared !== null) return item.prepared;
  const { intent } = item,
    connection = intent.connection;
  if (
    intent.action !== "stop" ||
    intent.end === null ||
    connection.provider === "none"
  )
    throw new Error("Invalid queued intent.");
  if (intent.remote === null) {
    // Started and stopped on different devices, the interval is only in
    // order once each end is on the server's clock.
    const stopped = correctedStop(
      intent,
      clock.clockOffset,
      clock.startClockOffset,
    );
    if (stopped.end <= stopped.start)
      return { status: "terminal", code: "invalid_time" };
    const interval = normalizedInterval(stopped, Date.now());
    if (connection.provider === "threeggle")
      return {
        provider: "threeggle",
        request: {
          client: "book-tracker",
          action: "create_interval",
          requestId: intent.operationId,
          description: intent.description,
          projectId: connection.projectId,
          startTime: Date.parse(interval.start),
          endTime: Date.parse(interval.end),
        },
      };
    return {
      provider: "toggl",
      action: "create_interval",
      ...interval,
      description: intent.description,
      entryId: null,
    };
  }
  if (
    connection.provider === "threeggle" &&
    intent.remote.provider === "threeggle"
  ) {
    const lookup = await threeggleRequest(token, {
      client: "book-tracker",
      action: "entry",
      entryKey: intent.remote.entryKey,
    });
    if (!lookup.response.ok) return failureOutcome(lookup);
    if (!("entry" in lookup.response.result))
      throw new Error("Threeggle did not return an entry.");
    const entry = lookup.response.result.entry;
    // A completed target is sent to stop as well: its immutable receipt then
    // records already_stopped without changing the user's remote edits.
    const cappedEnd = Math.min(
      correctedStop(intent, clock.clockOffset, clock.startClockOffset).end,
      Date.now(),
    );
    if (entry.endTime === null && cappedEnd <= entry.startTime)
      return { status: "paused", code: "end_before_start" };
    return {
      provider: "threeggle",
      request: {
        client: "book-tracker",
        action: "stop",
        requestId: intent.operationId,
        entryKey: intent.remote.entryKey,
        endTime: cappedEnd,
      },
    };
  }
  if (connection.provider !== "toggl" || intent.remote.provider !== "toggl")
    throw new Error("Timer provider mismatch.");
  const end = Math.min(
    correctedStop(intent, clock.clockOffset, clock.startClockOffset).end,
    Date.now(),
  );
  if (end <= Date.parse(intent.start))
    return { status: "paused", code: "end_before_start" };
  return {
    provider: "toggl",
    action: "stop",
    start: intent.start,
    end: new Date(end).toISOString(),
    description: intent.description,
    entryId: intent.remote.entryId,
  };
}
function togglStopFailure(status: number): Outcome {
  if (status === 401 || status === 403)
    return { status: "paused", code: "unauthorized" };
  if (status === 429 || status >= 500)
    return {
      status: "pending",
      code: status === 429 ? "rate_limited" : "provider_unavailable",
      retryAt: Date.now() + 60000,
    };
  return { status: "terminal", code: `provider_${status}` };
}
async function stopToggl(
  token: string,
  item: QueueV2,
  prepared: Extract<PreparedRequest, { provider: "toggl" }>,
  inline: boolean,
): Promise<Outcome> {
  const waitOnRateLimit = !inline;
  const connection = item.intent.connection;
  if (
    connection.provider !== "toggl" ||
    prepared.entryId === null ||
    prepared.end === null
  )
    throw new Error("Invalid targeted Toggl stop.");
  const target = `/workspaces/${connection.workspaceId}/time_entries/${prepared.entryId}`;
  const lookup = () =>
    togglFetch(
      token,
      "GET",
      `/me/time_entries/${prepared.entryId}`,
      undefined,
      { waitOnRateLimit },
    );
  const completed = (value: unknown): Outcome => {
    const finalEntry = decodeTogglTimerEntry(value);
    if (finalEntry.id !== prepared.entryId || finalEntry.duration < 0)
      throw new Error("Toggl did not confirm the completed target.");
    return {
      status: "synced",
      code: null,
      remote: { provider: "toggl", entryId: finalEntry.id },
      interval: {
        start: new Date(finalEntry.start).toISOString(),
        end: new Date(
          Date.parse(finalEntry.start) + finalEntry.duration * 1000,
        ).toISOString(),
      },
    };
  };
  // Only the accept callable's own delivery stops at Toggl's clock: it runs
  // within a second of the tap. A redelivered stop_now (after a 429, a 5xx
  // or a lost lease) would land a minute or more late, so it takes the
  // recorded-end path below and stops at the tap time instead. That end
  // was put on the server's clock when the request was prepared.
  if (prepared.action === "stop_now" && inline) {
    let onlineReply = await togglFetch(
      token,
      "PATCH",
      `${target}/stop`,
      undefined,
      { waitOnRateLimit },
    );
    // Toggl's targeted stop refuses a completed entry. Read the existing
    // result instead of reopening or extending it after an external switch.
    if (onlineReply.status === 409) onlineReply = await lookup();
    if (!onlineReply.ok) return togglStopFailure(onlineReply.status);
    return completed(await onlineReply.json());
  }
  const existing = await lookup();
  if (!existing.ok) return togglStopFailure(existing.status);
  const entry = decodeTogglTimerEntry(await existing.json());
  if (entry.id !== prepared.entryId)
    throw new Error("Toggl returned a different target.");
  if (entry.duration >= 0) return completed(entry);
  // A client clock ahead of the server must not stop the entry in the future.
  const end = new Date(
    Math.min(Date.parse(prepared.end), Date.now()),
  ).toISOString();
  if (Date.parse(end) <= Date.parse(entry.start))
    return { status: "paused", code: "end_before_start" };
  // A delayed offline stop keeps its recorded end, but never sends stale
  // description/project/start/duration fields. Toggl derives duration from
  // the current start. The provider offers no conditional update for this
  // offline timestamp; a concurrent external stop remains a provider limit.
  const reply = await togglFetch(
    token,
    "PUT",
    target,
    { stop: end },
    { waitOnRateLimit },
  );
  if (!reply.ok) return togglStopFailure(reply.status);
  return completed(await reply.json());
}
// `inline` is the accept callable's first delivery: its receipt is current,
// and a Toggl 429 becomes a pending retry for the queue instead of a sleep
// inside the reader's tap.
async function send(
  token: string,
  item: QueueV2,
  prepared: PreparedRequest,
  inline: boolean,
): Promise<Outcome> {
  if (prepared.provider === "threeggle") {
    const result = await threeggleRequest(token, prepared.request);
    if (
      !result.response.ok &&
      prepared.request.action === "stop" &&
      result.response.error.code === "invalid_time" &&
      result.response.error.details &&
      "reason" in result.response.error.details &&
      result.response.error.details.reason === "end_before_start"
    )
      return {
        status: "paused",
        code: "end_before_start",
        response: result.response,
      };
    if (
      result.response.requestId !== undefined &&
      result.response.requestId !== prepared.request.requestId
    )
      throw new Error("Threeggle returned a different operation.");
    if (result.response.ok) {
      if (!("disposition" in result.response.result))
        throw new Error("Threeggle returned a different action.");
      const receipt = result.response.result;
      const valid =
        prepared.request.action === "start"
          ? receipt.disposition === "started"
          : prepared.request.action === "create_interval"
            ? receipt.disposition === "created"
            : (receipt.disposition === "stopped" ||
                receipt.disposition === "already_stopped") &&
              receipt.entry.key === prepared.request.entryKey;
      if (!valid || result.response.requestId !== prepared.request.requestId)
        throw new Error("Threeggle returned a mismatched write receipt.");
      // A first delivery executed just now, so its receipt is current.
      if (prepared.request.action === "start" && !inline) {
        // Receipts retain execution-time state, even after an external stop or
        // deletion. Check every redelivered start, including retries whose
        // attempt counter was reset after credential repair.
        const lookup = await threeggleRequest(token, {
          client: "book-tracker",
          action: "entry",
          entryKey: receipt.entry.key,
        });
        const original = writeOutcome(result);
        if (!lookup.response.ok)
          return {
            ...failureOutcome(lookup),
            response: original.response,
            observation: lookup.response,
          };
        if (
          !("entry" in lookup.response.result) ||
          lookup.response.result.entry.key !== receipt.entry.key
        )
          throw new Error("Threeggle returned a different start entry.");
        const current = lookup.response.result.entry;
        return {
          ...original,
          start: new Date(current.startTime).toISOString(),
          observation: lookup.response,
          ...(current.endTime === null
            ? {}
            : {
                interval: {
                  start: new Date(current.startTime).toISOString(),
                  end: new Date(current.endTime).toISOString(),
                },
              }),
        };
      }
    }
    return writeOutcome(result);
  }
  const connection = item.intent.connection;
  if (connection.provider !== "toggl")
    throw new Error("Invalid Toggl connection.");
  if (prepared.action === "stop" || prepared.action === "stop_now")
    return stopToggl(token, item, prepared, inline);
  const start = Math.floor(Date.parse(prepared.start) / 1000);
  const end =
    prepared.end === null ? null : Math.floor(Date.parse(prepared.end) / 1000);
  if (end !== null && end <= start)
    return { status: "terminal", code: "invalid_time" };
  const body = {
    created_with: "book-tracker",
    description: prepared.description,
    project_id: connection.projectId,
    workspace_id: connection.workspaceId,
    start: new Date(start * 1000).toISOString(),
    duration: end === null ? -start : end - start,
    ...(end === null ? {} : { stop: new Date(end * 1000).toISOString() }),
  };
  const reply = await togglFetch(
    token,
    "POST",
    `/workspaces/${connection.workspaceId}/time_entries`,
    body,
    { waitOnRateLimit: !inline },
  );
  if (!reply.ok) {
    if (reply.status === 401 || reply.status === 403)
      return { status: "paused", code: "unauthorized" };
    if (reply.status === 429)
      return {
        status: "pending",
        code: "rate_limited",
        retryAt: Date.now() + 60000,
      };
    if (reply.status >= 500)
      return {
        status: "outcome-unknown",
        code: "provider_unavailable",
        retryAt: Date.now() + 60000,
      };
    return { status: "terminal", code: `provider_${reply.status}` };
  }
  const value: unknown = await reply.json();
  if (prepared.action === "start") {
    const entry = decodeStartedTogglEntry(value);
    return {
      status: "synced",
      code: null,
      remote: { provider: "toggl", entryId: entry.id },
      start: new Date(entry.start).toISOString(),
    };
  }
  return {
    status: "synced",
    code: null,
    remote: {
      provider: "toggl",
      entryId: decodeCreatedTogglEntryId(value),
    },
    interval: {
      start: new Date(start * 1000).toISOString(),
      end: new Date((end ?? start) * 1000).toISOString(),
    },
  };
}

// `inline` carries a row claimed by the transaction that created it, so its
// request has never crossed the remote boundary and is already persisted.
export async function processTimerQueue(
  uid: string,
  operationId: string,
  inline?: ClaimedRow & { token: string | null },
  coldStart = takeColdStart(),
): Promise<InlineDelivery | null> {
  const p = paths(uid),
    ref = p.queues.doc(operationId),
    timing = phaseTimer("timetracking.queue_timing", coldStart);
  const delivery: ClaimedRow | null =
    inline ??
    (await db.runTransaction(async (tx) => {
      // The acknowledgement holds the clocks the row's device times are
      // corrected by; it is read in the same getAll, so it costs no trip.
      const [snap, user, ack] = await tx.getAll(
        ref,
        p.user,
        p.acks.doc(operationId),
      );
      if (!snap.exists || snap.get("resolution")) return null;
      const row = decodeQueueV2(snap.data());
      if (
        row.successorId ||
        row.status === "synced" ||
        row.status === "terminal" ||
        row.status === "outcome-unknown" ||
        row.status === "paused"
      )
        return null;
      if (
        row.status === "processing" &&
        row.claimedAt !== null &&
        row.claimedAt > Date.now() - LEASE_MS
      )
        return null;
      if (row.retryAt !== null && row.retryAt > Date.now()) return null;
      assertConnectionSnapshot(user, row.intent.connection);
      const { next, claimed } = claimRow(row);
      tx.set(ref, next);
      return claimed ? { item: next, clock: decodeStopClock(ack.data()) } : null;
    }));
  timing.mark("claim");
  if (delivery === null) {
    timing.log({ operationId, status: "skipped" });
    return null;
  }
  const { item, clock } = delivery;
  const token = inline
    ? inline.token
    : await timerCredential(uid, item.intent.connection);
  timing.mark("credential");
  let outcome: Outcome;
  if (token === null)
    outcome = { status: "paused", code: "credential_missing" };
  else {
    const prepared = await prepare(item, clock, token);
    timing.mark("prepare");
    if (!("provider" in prepared)) outcome = prepared;
    else {
      const ambiguous =
        prepared.provider === "toggl" &&
        (prepared.action === "start" || prepared.action === "create_interval");
      // An inline row was claimed and its request persisted by the
      // transaction that created it, so only an ambiguous Toggl POST still
      // needs its outcome-unknown marker before the request.
      const allowed =
        (inline !== undefined && item.prepared !== null && !ambiguous) ||
        (await db.runTransaction(async (tx) => {
          const [current, user] = await tx.getAll(ref, p.user);
          assertConnectionSnapshot(user, item.intent.connection);
          if (
            current.get("claimedAt") !== item.claimedAt ||
            current.get("attempts") !== item.attempts ||
            current.get("status") !== "processing" ||
            current.get("resolution")
          )
            return false;
          // Persist the canonical request before crossing the remote boundary.
          // A Toggl POST is ambiguous until its successful response is saved.
          tx.update(ref, {
            prepared,
            ...(ambiguous
              ? { status: "outcome-unknown", errorCode: "delivery_unconfirmed" }
              : {}),
          });
          return true;
        }));
      timing.mark("persist");
      if (!allowed) {
        timing.log({ operationId, status: "lease_lost" });
        return null;
      }
      try {
        outcome = await send(token, item, prepared, inline !== undefined);
      } catch (error) {
        // Transport and response-validation failures leave delivery unconfirmed.
        // This includes mismatched provider receipts; database transactions and
        // invariants outside send() still propagate without being reclassified.
        if (!(error instanceof Error)) throw error;
        outcome = {
          status: ambiguous ? "outcome-unknown" : "pending",
          code: "delivery_unconfirmed",
          retryAt: Date.now() + 30000,
        };
      }
      timing.mark("remote");
    }
  }
  const bookRef = db.doc(`users/${uid}/books/${item.intent.bookId}`);
  // No user read: every path here verified the live account moments ago in
  // this same call, inline rows in the accept transaction and queued rows
  // in the claim transaction above, and the remote call has already
  // happened, so its outcome is recorded rather than refused.
  const recorded = await db.runTransaction(async (tx) => {
    const [current, book, claim] = await tx.getAll(ref, bookRef, p.claim);
    if (
      current.get("claimedAt") !== item.claimedAt ||
      current.get("attempts") !== item.attempts ||
      current.get("resolution")
    )
      return;
    const raw: unknown = book.get("activeTimer");
    const timer =
      wireRecord(raw) && raw.version === 2 ? decodeTimerV2(raw) : null;
    const matching =
      timer !== null &&
      timer.timerId === item.intent.timerId &&
      timer.queueId === operationId;
    if (matching) {
      const currentClaim = decodeClaimV2(claim.data());
      if (
        currentClaim.state !== "active" ||
        currentClaim.bookId !== book.id ||
        JSON.stringify(currentClaim.timer) !== JSON.stringify(timer)
      )
        throw new Error("Timer and lifecycle diverged.");
      if (outcome.status === "synced") {
        if (item.intent.action === "start" && !outcome.interval) {
          if (!outcome.remote || !outcome.start)
            throw new Error("Remote start response is incomplete.");
          const remote: TimerV2 = {
            ...timer,
            state: "remote",
            remote: outcome.remote,
            start: outcome.start,
            queueId: null,
            errorCode: null,
          };
          tx.update(bookRef, { activeTimer: remote });
          tx.set(p.claim, claimV2(book.id, remote));
        } else {
          tx.update(bookRef, { activeTimer: null, activeTimerClock: null });
          tx.set(p.claim, idleV2(book.id, timer));
        }
      } else if (
        item.intent.action === "start" &&
        outcome.status === "terminal"
      ) {
        tx.update(bookRef, { activeTimer: null, activeTimerClock: null });
        tx.set(p.claim, idleV2(book.id, timer));
      } else {
        const stalled: TimerV2 = {
          ...timer,
          errorCode: outcome.code,
          ...(outcome.status === "outcome-unknown"
            ? { state: "outcome-unknown" as const }
            : {}),
        };
        tx.update(bookRef, { activeTimer: stalled });
        tx.set(p.claim, claimV2(book.id, stalled));
      }
    }
    tx.update(ref, {
      status: outcome.status,
      errorCode: outcome.code,
      retryAt: outcome.retryAt ?? null,
    });
    if (outcome.response || outcome.interval)
      tx.set(
        p.results.doc(operationId),
        {
          ...(outcome.response ? { response: outcome.response } : {}),
          ...(outcome.interval ? { interval: outcome.interval } : {}),
          ...(outcome.observation ? { observation: outcome.observation } : {}),
          ...(item.intent.action === "start" &&
          outcome.status === "synced" &&
          outcome.interval
            ? {
                readingPending: true,
                bookId: item.intent.bookId,
                description: item.intent.description,
              }
            : {}),
          recordedAt: Date.now(),
        },
        { merge: true },
      );
    return true;
  });
  timing.mark("record");
  timing.log({
    operationId,
    action: item.intent.action,
    provider: item.intent.connection.provider,
    status: outcome.status,
  });
  if (recorded && reportsFailure(item.intent.action, outcome)) {
    const failed = { ...item, status: outcome.status, errorCode: outcome.code };
    logger.warn(
      "time_tracking.operation_failed",
      projectedQueueFailure(failed),
    );
    await logIssue({ ...timerFailureIssue(failed), uid });
  }
  if (!recorded) return null;
  return {
    status: outcome.status,
    ...(outcome.response ? { response: outcome.response } : {}),
    ...(outcome.interval ? { interval: outcome.interval } : {}),
  };
}

export function projectedQueueFailure(item: QueueV2): {
  provider: string;
  operationId: string;
  errorCode: string | null;
  attempts: number;
  entryKeys: string[];
} {
  return {
    provider: item.intent.connection.provider,
    operationId: item.intent.operationId,
    errorCode:
      item.errorCode !== null && /^[a-z0-9_]{1,64}$/.test(item.errorCode)
        ? item.errorCode
        : null,
    attempts: item.attempts,
    entryKeys:
      item.intent.remote?.provider === "threeggle"
        ? [item.intent.remote.entryKey]
        : [],
  };
}

// Which recorded outcomes are operational failures worth an issue. A start
// refused with running_changed is the expected answer to a stale prefetched
// context: the client re-prompts with the activity Threeggle reported.
export function reportsFailure(
  action: QueueV2["intent"]["action"],
  outcome: { status: string; code?: string | null },
): boolean {
  if (action === "start" && outcome.code === "running_changed") return false;
  return ["terminal", "paused", "outcome-unknown"].includes(outcome.status);
}

export function timerFailureIssue(item: QueueV2) {
  const safe = projectedQueueFailure(item);
  return {
    level: "warn" as const,
    event: "time_tracking.operation_failed",
    code: safe.errorCode ?? "unknown",
    message: JSON.stringify(safe),
  };
}
