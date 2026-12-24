import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  limit,
  onSnapshot,
  query,
  waitForPendingWrites,
  where,
  writeBatch,
} from "firebase/firestore";
import type { Unsubscribe } from "firebase/firestore";
import { FirebaseError } from "firebase/app";
import { db } from "./db.ts";
import { auth } from "./auth.ts";
import { acceptWarmupSettled } from "./timerWarmup.ts";
import {
  clockProbe,
  clockRequest,
  installId,
  knownClockOffset,
  rememberClockSample,
  serverNow,
} from "./timerClock.ts";
import {
  listOutbox,
  putOutbox,
  removeOutbox,
  withTimerLock,
} from "./timerOutbox.ts";
import type { OutboxRecord } from "./timerOutbox.ts";
import {
  claimV2,
  decodeTimerControls,
  deviceOffset,
  stopClockFields,
  decodeTimerIntent,
  idleV2,
  initialQueue,
  operationAck,
  decodeTimerInterval,
  decodeQueueV2,
} from "../../../shared/timeTracking.ts";
import type {
  Connection,
  StopClock,
  TimerControls,
  TimerIntent,
  TimerStartClock,
  TimerV2,
  TimerInterval,
} from "../../../shared/timeTracking.ts";
import {
  decodeTimeTrackingResponse,
  wireRecord,
} from "../../../shared/time-tracking-api.ts";
import type {
  TimeTrackingContext,
  TimeTrackingResponse,
  TimeTrackingEntry,
} from "../../../shared/time-tracking-api.ts";
import { addError } from "../stores/errors.ts";
import { recordPerf } from "../launch-timing.ts";

export function isTimerV2(timer: unknown): timer is TimerV2 {
  return wireRecord(timer) && timer.version === 2;
}
let cachedControls: TimerControls | undefined;
const controlsWatchers = new Set<{
  next: (controls: TimerControls) => void;
  failed: (error: Error) => void;
}>();
let stopControls: Unsubscribe | undefined;

export function watchTimerControls(
  next: (controls: TimerControls) => void,
  failed: (error: Error) => void,
): Unsubscribe {
  const watcher = { next, failed };
  controlsWatchers.add(watcher);
  if (cachedControls !== undefined) next(cachedControls);
  if (stopControls === undefined) {
    const stop = onSnapshot(
      doc(db, "configuration", "timeTracking"),
      { includeMetadataChanges: true },
      (snap) => {
        // An empty cache is not a server decision that Threeggle is off.
        // Wait for confirmation, or use a real configuration cached earlier.
        if (!snap.exists() && snap.metadata.fromCache) return;
        const decoded = decodeTimerControls(snap.data());
        if (cachedControls?.threeggleEnabled === decoded.threeggleEnabled) return;
        cachedControls = decoded;
        for (const entry of [...controlsWatchers]) entry.next(decoded);
      },
      (error) => {
        stopControls = undefined;
        for (const entry of [...controlsWatchers]) entry.failed(error);
      },
    );
    if (controlsWatchers.size === 0) stop();
    else stopControls = stop;
  }
  return () => {
    controlsWatchers.delete(watcher);
    if (controlsWatchers.size === 0) {
      stopControls?.();
      stopControls = undefined;
    }
  };
}
export function inspectResult(value: unknown): {
  context: TimeTrackingContext;
  projects: { id: string; name: string }[];
} {
  if (!wireRecord(value)) throw new TypeError("Invalid connection response.");
  const context = decodeTimeTrackingResponse({
    apiVersion: 1,
    ok: true,
    result: value.context,
  });
  const projects = decodeTimeTrackingResponse({
    apiVersion: 1,
    ok: true,
    result: { projects: value.projects },
  });
  if (
    !context?.ok ||
    !("serviceId" in context.result) ||
    !projects?.ok ||
    !("projects" in projects.result)
  )
    throw new TypeError("Invalid connection response.");
  return { context: context.result, projects: projects.result.projects };
}
export function newTimerIntent(
  bookId: string,
  description: string,
  connection: Connection,
): TimerIntent {
  return {
    version: 2,
    action: "start",
    operationId: crypto.randomUUID(),
    timerId: crypto.randomUUID(),
    bookId,
    connection,
    start: new Date().toISOString(),
    end: null,
    description,
    remote: null,
  };
}
export function stopTimerIntent(
  bookId: string,
  description: string,
  timer: TimerV2,
  now = Date.now(),
): TimerIntent {
  return decodeTimerIntent({
    version: 2,
    action: "stop",
    operationId: crypto.randomUUID(),
    timerId: timer.timerId,
    bookId,
    connection: timer.connection,
    start: timer.start,
    end: new Date(now).toISOString(),
    description,
    remote: timer.remote,
  });
}
function belongs(uid: string): void {
  if (auth.currentUser?.uid !== uid)
    throw new Error("Sign in to the account that owns this timer operation.");
}
function commitLocal(row: OutboxRecord): Promise<void> {
  belongs(row.uid);
  const intent = row.intent,
    book = doc(db, "users", row.uid, "books", intent.bookId),
    claim = doc(db, "users", row.uid, "timerLifecycle", "current");
  const batch = writeBatch(db),
    now = Date.now(),
    // The batch may reach the server long after this commit, so the server
    // cannot measure this device's clock from it; it carries this device's
    // offset as last measured (timerClock.ts), or none.
    live = knownClockOffset(),
    install = installId();
  let stopClock: StopClock | null = null;
  if (intent.action === "start") {
    const timer: TimerV2 = {
      version: 2,
      timerId: intent.timerId,
      operationId: intent.operationId,
      connection: intent.connection,
      state: "local",
      start: intent.start,
      claimedAt: Date.parse(intent.start),
      remote: null,
      queueId: null,
      errorCode: null,
    };
    // Another device may stop this timer: the book keeps the offset of the
    // clock that stamped the start, beside the timer (TimerStartClock).
    const startClock: TimerStartClock | null =
      live === null
        ? null
        : { timerId: intent.timerId, startClockOffset: live, installId: install };
    batch.update(book, { activeTimer: timer, activeTimerClock: startClock });
    batch.set(claim, claimV2(intent.bookId, timer));
  } else {
    const timer = row.timer;
    if (!timer)
      throw new Error("A stop operation must preserve the timer it stopped.");
    // The end is this device's tap; the start the starting device's.
    if (intent.action === "stop")
      stopClock = {
        clockOffset: deviceOffset(row.startClock, live, install),
        startClockOffset: row.startClock?.startClockOffset ?? null,
      };
    if (timer.remote !== null && intent.action === "stop") {
      const stopping: TimerV2 = {
        ...timer,
        state: "stopping",
        operationId: intent.operationId,
        queueId: intent.operationId,
        errorCode: null,
      };
      batch.update(book, { activeTimer: stopping });
      batch.set(claim, claimV2(intent.bookId, stopping));
    } else {
      batch.update(book, { activeTimer: null, activeTimerClock: null });
      batch.set(
        claim,
        idleV2(intent.bookId, { ...timer, operationId: intent.operationId }),
      );
    }
    if (intent.action === "stop" && intent.connection.provider !== "none")
      batch.set(
        doc(db, "users", row.uid, "timeTrackingQueue", intent.operationId),
        initialQueue(intent, Date.parse(intent.end ?? intent.start)),
      );
  }
  // Store the full canonical intent: an acknowledgement cannot authorize a
  // second body that happens to reuse the same ID. A stop's clocks go here,
  // where the worker reads them, never on the queue row (shared/timeTracking.ts).
  batch.set(doc(db, "users", row.uid, "timerOperations", intent.operationId), {
    ...operationAck(intent, now),
    intent,
    ...(stopClock === null ? {} : stopClockFields(stopClock)),
  });
  return batch.commit();
}
const QUEUE_STATUSES = [
  "pending",
  "processing",
  "synced",
  "paused",
  "terminal",
  "outcome-unknown",
] as const;

export type AcceptDelivery = {
  status: (typeof QUEUE_STATUSES)[number];
  response?: TimeTrackingResponse;
  interval?: TimerInterval;
};

export type TimerDeliveryResult =
  | { state: "accepted"; outcome?: AcceptDelivery }
  | { state: "pending" }
  | { state: "rejected" };

function decodeAcceptDelivery(value: unknown): AcceptDelivery | undefined {
  if (value === undefined) return undefined;
  if (!wireRecord(value)) throw new Error("Invalid inline timer delivery.");
  const status = QUEUE_STATUSES.find((candidate) => candidate === value.status);
  if (status === undefined) throw new Error("Invalid inline timer delivery status.");
  const response =
    value.response === undefined
      ? undefined
      : decodeTimeTrackingResponse(value.response);
  const interval =
    value.interval === undefined
      ? undefined
      : decodeTimerInterval(value.interval);
  return {
    status,
    ...(response === undefined ? {} : { response }),
    ...(interval === undefined ? {} : { interval }),
  };
}

export type StartReceiptOutcome =
  | { kind: "started" }
  | { kind: "refused"; current: TimeTrackingEntry | null }
  | { kind: "failed" }
  | { kind: "missing" }
  | { kind: "unknown" };

export function startReceiptFromResponse(
  response: TimeTrackingResponse | undefined,
): StartReceiptOutcome {
  if (response === undefined) return { kind: "missing" };
  if (response.ok) return { kind: "started" };
  if (response.error.code !== "running_changed") return { kind: "failed" };
  const details = response.error.details;
  if (details === undefined || !("current" in details)) {
    throw new Error("Threeggle refused the start without its running activity.");
  }
  return { kind: "refused", current: details.current };
}

async function sendRow(
  row: OutboxRecord,
): Promise<{ confirmed: boolean; outcome?: AcceptDelivery }> {
  belongs(row.uid);
  if (row.method === "batch") {
    await commitLocal(row);
    return { confirmed: false };
  }
  if (row.method === "accept") {
    // A call sent while the warm-up is in flight would boot a second
    // instance; the warm one answers sooner.
    await acceptWarmupSettled();
    // The clock fields let the server correct this device's times by its
    // clock offset, as it stands now, even on a replay hours after the tap.
    const { timerAccept } = await import("./functions.ts");
    const probe = clockProbe();
    const live = knownClockOffset();
    const reply = await timerAccept({
      intent: row.intent,
      expectedRunning: row.expectedRunning,
      ...clockRequest(
        probe,
        row.intent.action === "start"
          ? live
          : deviceOffset(row.startClock, live, installId()),
      ),
    });
    rememberClockSample(reply.data, probe);
    const confirmed =
      wireRecord(reply.data) &&
      reply.data.accepted === true &&
      reply.data.operationId === row.id;
    const outcome =
      confirmed && wireRecord(reply.data)
        ? decodeAcceptDelivery(reply.data.delivery)
        : undefined;
    return { confirmed, ...(outcome === undefined ? {} : { outcome }) };
  }
  if (row.method === "clear") {
    const { timerClear } = await import("./functions.ts");
    await timerClear({ intent: row.intent, remoteChecked: true });
    return { confirmed: false };
  }
  const { timerReplace } = await import("./functions.ts");
  await timerReplace({
    sourceOperationId: row.sourceId,
    intent: row.intent,
    reviewed: true,
    ...(row.correctedProjectId === null
      ? {}
      : { correctedProjectId: row.correctedProjectId }),
  });
  return { confirmed: false };
}
async function accepted(row: OutboxRecord): Promise<boolean> {
  belongs(row.uid);
  const ack = await getDocFromServer(
    doc(db, "users", row.uid, "timerOperations", row.id),
  );
  if (ack.exists()) {
    const intent = decodeTimerIntent(ack.get("intent"));
    if (
      JSON.stringify(intent) !== JSON.stringify(decodeTimerIntent(row.intent))
    )
      throw new Error("Timer acknowledgement does not match its saved intent.");
    return true;
  }
  // Retained queue rows provide another durable acceptance record. A missing
  // row is never by itself evidence that an earlier submission did not land.
  const queue = await getDocFromServer(
    doc(db, "users", row.uid, "timeTrackingQueue", row.id),
  );
  if (!queue.exists()) return false;
  if (
    JSON.stringify(decodeTimerIntent(queue.get("intent"))) !==
    JSON.stringify(decodeTimerIntent(row.intent))
  )
    throw new Error("Queue operation does not match its saved intent.");
  return true;
}
function permanent(error: unknown): boolean {
  return (
    error instanceof FirebaseError &&
    [
      "permission-denied",
      "failed-precondition",
      "functions/failed-precondition",
      "functions/invalid-argument",
      "functions/permission-denied",
      "functions/not-found",
      "functions/already-exists",
    ].includes(error.code)
  );
}
export async function submitTimerOperation(
  row: OutboxRecord,
): Promise<{ delivery: Promise<TimerDeliveryResult> }> {
  belongs(row.uid);
  await putOutbox(row);
  // Do not await Firestore's offline commit in the UI. Its local timer
  // snapshot is immediate; reconciliation retains the interval on rejection.
  const delivery = deliverSavedOperation(row).catch((): TimerDeliveryResult => {
    addError(
      "Your timer operation is saved on this device and will retry when you reconnect.",
    );
    return { state: "pending" };
  });
  return { delivery };
}

// Acceptance is durable intent, not proof that a remote timer has stopped.
// Wait for the worker's result before suggesting an online reading duration.
// When `preferInline` is set (online remote stop via `accept`), wait for the
// callable's inline delivery outcome first so the common online path needs no
// Firestore listeners at all.
export function waitForTimerStop(
  uid: string,
  operationId: string,
  signal: AbortSignal,
  delivery?: Promise<TimerDeliveryResult>,
  preferInline = false,
): Promise<TimerInterval | null> {
  belongs(uid);
  if (!navigator.onLine || signal.aborted) return Promise.resolve(null);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    let done = false;
    let listenersOpen = false;
    let stopResult = () => {};
    let stopQueue = () => {};
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      interval: TimerInterval | null,
      error: unknown,
      source: "inline" | "listener" | "none",
      outcome: "interval" | "refused" | "timeout" | "offline" | "aborted" | "rejected" | "error",
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      stopResult();
      stopQueue();
      window.removeEventListener("offline", onOffline);
      signal.removeEventListener("abort", onAbort);
      recordPerf("timer-stop", performance.now() - started, {
        source,
        outcome,
      });
      if (error !== undefined) reject(error);
      else resolve(interval);
    };
    const onOffline = () => finish(null, undefined, "none", "offline");
    const onAbort = () => finish(null, undefined, "none", "aborted");
    const timeout = setTimeout(() => finish(null, undefined, "none", "timeout"), 15000);
    const openListeners = () => {
      if (done || listenersOpen) return;
      listenersOpen = true;
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      stopResult = onSnapshot(
        doc(db, "users", uid, "timeTrackingResults", operationId),
        (snap) => {
          if (!snap.exists()) return;
          try {
            belongs(uid);
            const interval: unknown = snap.get("interval");
            if (interval !== undefined) {
              finish(decodeTimerInterval(interval), undefined, "listener", "interval");
              return;
            }
            // Reader compatibility with receipts saved before interval projection.
            const response = decodeTimeTrackingResponse(snap.get("response"));
            if (
              response?.ok &&
              "entry" in response.result &&
              response.result.entry.endTime !== null
            )
              finish(
                {
                  start: new Date(response.result.entry.startTime).toISOString(),
                  end: new Date(response.result.entry.endTime).toISOString(),
                },
                undefined,
                "listener",
                "interval",
              );
          } catch (error) {
            finish(null, error, "listener", "error");
          }
        },
        (error) => finish(null, error, "listener", "error"),
      );
      stopQueue = onSnapshot(
        doc(db, "users", uid, "timeTrackingQueue", operationId),
        (snap) => {
          if (!snap.exists()) return;
          try {
            belongs(uid);
            const row = decodeQueueV2(snap.data());
            if (
              ["terminal", "paused"].includes(row.status) ||
              row.resolution ||
              row.successorId
            )
              finish(
                null,
                new Error(
                  "The remote stop needs review. Open Time tracking in settings before adding reading time.",
                ),
                "listener",
                "refused",
              );
          } catch (error) {
            finish(null, error, "listener", "error");
          }
        },
        (error) => finish(null, error, "listener", "error"),
      );
    };
    window.addEventListener("offline", onOffline);
    signal.addEventListener("abort", onAbort);
    if (delivery !== undefined) {
      void delivery.then((result) => {
        if (done) return;
        if (result.state === "rejected") {
          finish(
            null,
            new Error(
              "The stop was refused. Open Time tracking in settings to recover the saved operation before adding reading time.",
            ),
            "inline",
            "rejected",
          );
          return;
        }
        if (result.state === "accepted" && result.outcome !== undefined) {
          if (result.outcome.interval !== undefined) {
            finish(result.outcome.interval, undefined, "inline", "interval");
            return;
          }
          if (["terminal", "paused"].includes(result.outcome.status)) {
            finish(
              null,
              new Error(
                "The remote stop needs review. Open Time tracking in settings before adding reading time.",
              ),
              "inline",
              "refused",
            );
            return;
          }
        }
        if (preferInline) openListeners();
      });
    }
    if (!preferInline || delivery === undefined) {
      openListeners();
    } else {
      // Open Firestore fallback listeners if the callable reply does not
      // arrive promptly (e.g. cold start or warm-up wait), so a recorded
      // result or refusal is still surfaced within the 15s wait.
      fallbackTimer = setTimeout(openListeners, 2500);
    }
  });
}
async function deliverSavedOperation(
  row: OutboxRecord,
): Promise<TimerDeliveryResult> {
  return sendRow(row)
    .then(async ({ confirmed, outcome }) => {
      if (confirmed || (navigator.onLine && (await accepted(row)))) {
        await removeOutbox(row.uid, row.id);
      }
      return {
        state: "accepted" as const,
        ...(outcome === undefined ? {} : { outcome }),
      };
    })
    .catch(async (error: unknown) => {
      if (permanent(error)) {
        if (navigator.onLine && (await accepted(row))) {
          await removeOutbox(row.uid, row.id);
          return { state: "accepted" as const };
        } else {
          await putOutbox({
            ...row,
            state: "recovery",
            errorCode: error instanceof FirebaseError ? error.code : "rejected",
          });
          addError(
            "Your timer operation was saved for recovery. Open Time tracking in settings.",
          );
          return { state: "rejected" as const };
        }
      } else {
        addError(
          "Your timer operation is saved on this device and will retry when you reconnect.",
        );
        return { state: "pending" as const };
      }
    });
}
// The server starts an accepted start at its own clock, not at the tap. A
// start still unsent minutes after the tap is not what the reader asked for,
// so it goes to recovery instead of starting a timer hours late. A stop
// carries its own end and replays at any age.
export const START_REPLAY_MS = 2 * 60 * 1000;
function staleStart(row: OutboxRecord, now: number): boolean {
  return (
    row.method === "accept" &&
    row.intent.action === "start" &&
    now - Date.parse(row.intent.start) > START_REPLAY_MS
  );
}
export async function reconcileTimerOutbox(uid: string): Promise<void> {
  if (!navigator.onLine) return;
  await withTimerLock(uid, async () => {
    belongs(uid);
    // Wait for this client's earlier Firestore submissions to settle before
    // looking up acknowledgements or attempting the identical batch again.
    try {
      await waitForPendingWrites(db);
    } catch (error) {
      // Rejected offline batches have settled too. Reconcile their durable
      // acknowledgements before classifying an operation as rejected.
      if (!permanent(error)) throw error;
    }
    belongs(uid);
    for (const row of await listOutbox(uid)) {
      if (await accepted(row)) {
        await removeOutbox(uid, row.id);
        continue;
      }
      if (row.state === "recovery") continue;
      if (staleStart(row, Date.now())) {
        await putOutbox({ ...row, state: "recovery", errorCode: "stale_start" });
        addError(
          `Reading “${row.intent.description}” was not started: the start could not be sent within two minutes. Start it again if you are still reading.`,
        );
        continue;
      }
      let confirmed = false;
      try {
        ({ confirmed } = await sendRow(row));
      } catch (error) {
        if (!permanent(error)) throw error;
        // A Rules rejection may race an already accepted delivery from a
        // different tab. Read durable proof again before offering recovery.
        if (await accepted(row)) {
          await removeOutbox(uid, row.id);
          continue;
        }
        await putOutbox({
          ...row,
          state: "recovery",
          errorCode: error instanceof FirebaseError ? error.code : "rejected",
        });
        continue;
      }
      if (confirmed || (await accepted(row))) await removeOutbox(uid, row.id);
    }
  });
}
// Threeggle refuses a start whose expectedRunning no longer matches its
// running activity, atomically and with that activity in the receipt. The
// accept callable records the receipt before it returns, so a start it
// accepted reads it here: the running activity when the start was refused
// as running_changed, otherwise null. The tap holds its button while it
// reads, so the read is bounded, and a read that fails or times out is
// "unknown": the start may well be running, and the recovery pass surfaces
// a real refusal (surfaceRefusedStarts).
export const RECEIPT_TIMEOUT_MS = 5_000;
const receiptTimeout = new Error("The receipt read timed out.");
export async function readStartReceipt(
  uid: string,
  operationId: string,
): Promise<StartReceiptOutcome> {
  belongs(uid);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(receiptTimeout),
      RECEIPT_TIMEOUT_MS,
    );
  });
  const result = await Promise.race([
    getDocFromServer(doc(db, "users", uid, "timeTrackingResults", operationId)),
    deadline,
  ]).then(
    (snap) => snap,
    // Only a read that did not come back is "unknown"; a refused or broken
    // one is a bug and is thrown.
    (error: unknown) => {
      if (error === receiptTimeout || (error instanceof FirebaseError && error.code === "unavailable")) return null;
      throw error;
    },
  ).finally(() => clearTimeout(timer));
  if (result === null) return { kind: "unknown" };
  if (!result.exists() || result.get("response") === undefined) return { kind: "missing" };
  return startReceiptFromResponse(decodeTimeTrackingResponse(result.get("response")));
}
// Start operations a live tap (startTimerV2) still owns: it reads their
// receipt, acknowledges a refusal and prompts to switch itself, so the
// recovery pass must not also report them.
export const startsInFlight = new Set<string>();
// A running_changed refusal the tap that sent the start never saw: its
// delivery hit the client deadline, a concurrent replay delivered it, or the
// receipt could not be read. Nothing started remotely and the server cleared
// the starting timer, but logs no issue for it (an expected answer to a
// stale snapshot). So the reader learns what Threeggle was tracking here,
// and the row is settled as the tap would have. It is not started again: a
// background pass long after the tap must not start or switch a timer.
//
// Only a refusal of a tap from the last day is still news. Older ones (the
// first pass after this shipped would otherwise find every historical one)
// stay unacknowledged in the Settings recovery list, and cannot crowd a new
// one out of the limit. A start row is only ever created by the accept
// callable, so its createdAt is the server's clock at acceptance, and the
// cutoff is put on the server's clock too (serverNow).
export const REFUSAL_RECENT_MS = 24 * 60 * 60 * 1000;
export async function surfaceRefusedStarts(
  uid: string,
  now = serverNow(),
): Promise<void> {
  belongs(uid);
  const since = now - REFUSAL_RECENT_MS;
  const rows = await getDocsFromServer(
    query(
      collection(db, "users", uid, "timeTrackingQueue"),
      where("errorCode", "==", "running_changed"),
      where("resolution", "==", null),
      where("createdAt", ">=", since),
      limit(20),
    ),
  );
  for (const snap of rows.docs) {
    const row = decodeQueueV2(snap.data());
    if (row.intent.action !== "start" || row.status !== "terminal") continue;
    if (startsInFlight.has(row.intent.operationId)) continue;
    const receipt = await readStartReceipt(uid, row.intent.operationId);
    if (receipt.kind === "unknown") continue; // the next pass reads it again
    if (receipt.kind !== "refused")
      throw new Error("A refused timer start has no refusal receipt.");
    // The banner goes first: an acknowledge that lands but times out on
    // the client would otherwise lose it, and the next pass would no longer
    // find the row. A failed acknowledge costs at most a repeat.
    addError(
      receipt.current === null
        ? `Reading “${row.intent.description}” did not start because Threeggle's activity changed. Start it again if you are still reading.`
        : `Threeggle was tracking “${receipt.current.description}”, so reading “${row.intent.description}” did not start. Start it again to switch.`,
    );
    const { timerAcknowledge } = await import("./functions.ts");
    await timerAcknowledge({
      operationId: row.intent.operationId,
      remoteChecked: true,
    });
  }
}
// Whether a legacy togglQueue row offers its acknowledge button: a create
// the server's acknowledgeLegacyTogglFailure would accept, which enforces
// it. Its claimedAt is the server's clock, so `now` is too (serverNow).
export function legacyAcknowledgeable(
  get: (field: string) => unknown,
  now: number,
): boolean {
  const state = get("status"),
    attempts = get("attempts"),
    claimed = get("claimedAt");
  const capped = typeof attempts === "number" && attempts >= 5;
  const stale =
    typeof claimed === "object" &&
    claimed !== null &&
    "toMillis" in claimed &&
    typeof claimed.toMillis === "function" &&
    claimed.toMillis() < now - 21600000;
  return (
    get("type") === "create" &&
    (state === "outcome-unknown" ||
      (state === "error" && capped) ||
      (state === "processing" && capped && stale))
  );
}
export function pendingOperation(
  uid: string,
  intent: TimerIntent,
  method: OutboxRecord["method"],
  timer: TimerV2 | null = null,
  expectedRunning: OutboxRecord["expectedRunning"] = null,
  startClock: TimerStartClock | null = null,
): OutboxRecord {
  return {
    uid,
    id: intent.operationId,
    intent,
    timer,
    startClock,
    method,
    expectedRunning,
    sourceId: null,
    correctedProjectId: null,
    state: "pending",
    errorCode: null,
  };
}
