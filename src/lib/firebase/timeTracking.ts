import {
  doc,
  getDocFromServer,
  onSnapshot,
  waitForPendingWrites,
  writeBatch,
} from "firebase/firestore";
import type { Unsubscribe } from "firebase/firestore";
import { FirebaseError } from "firebase/app";
import { db } from "./db.ts";
import { auth } from "./auth.ts";
import { timerAccept, timerClear, timerReplace } from "./functions.ts";
import { acceptWarmupSettled } from "./timerWarmup.ts";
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
  decodeTimerIntent,
  idleV2,
  initialQueue,
  operationAck,
  decodeTimerInterval,
  decodeQueueV2,
} from "../../../shared/timeTracking.ts";
import type {
  Connection,
  TimerControls,
  TimerIntent,
  TimerV2,
  TimerInterval,
} from "../../../shared/timeTracking.ts";
import {
  decodeTimeTrackingResponse,
  wireRecord,
} from "../../../shared/time-tracking-api.ts";
import type {
  TimeTrackingContext,
  TimeTrackingEntry,
} from "../../../shared/time-tracking-api.ts";
import { addError } from "../stores/errors.ts";

export function isTimerV2(timer: unknown): timer is TimerV2 {
  return wireRecord(timer) && timer.version === 2;
}
export function watchTimerControls(
  next: (controls: TimerControls) => void,
  failed: (error: Error) => void,
): Unsubscribe {
  return onSnapshot(
    doc(db, "configuration", "timeTracking"),
    { includeMetadataChanges: true },
    (snap) => {
      // An empty cache is not a server decision to use the legacy writer.
      // Wait for confirmation, or use a real configuration cached earlier.
      if (!snap.exists() && snap.metadata.fromCache) return;
      next(decodeTimerControls(snap.data()));
    },
    failed,
  );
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
    now = Date.now();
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
    batch.update(book, { activeTimer: timer });
    batch.set(claim, claimV2(intent.bookId, timer));
  } else {
    const timer = row.timer;
    if (!timer)
      throw new Error("A stop operation must preserve the timer it stopped.");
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
      batch.update(book, { activeTimer: null });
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
  // second body that happens to reuse the same ID.
  batch.set(doc(db, "users", row.uid, "timerOperations", intent.operationId), {
    ...operationAck(intent, now),
    intent,
  });
  return batch.commit();
}
async function sendRow(row: OutboxRecord): Promise<void> {
  belongs(row.uid);
  if (row.method === "batch") return commitLocal(row);
  if (row.method === "accept") {
    // A call sent while the warm-up is in flight would boot a second
    // instance; the warm one answers sooner.
    await acceptWarmupSettled();
    await timerAccept({
      intent: row.intent,
      expectedRunning: row.expectedRunning,
    });
    return;
  }
  if (row.method === "clear") {
    await timerClear({ intent: row.intent, remoteChecked: true });
    return;
  }
  await timerReplace({
    sourceOperationId: row.sourceId,
    intent: row.intent,
    reviewed: true,
    ...(row.correctedProjectId === null
      ? {}
      : { correctedProjectId: row.correctedProjectId }),
  });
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
type TimerDelivery = "accepted" | "pending" | "rejected";
export async function submitTimerOperation(
  row: OutboxRecord,
): Promise<{ delivery: Promise<TimerDelivery> }> {
  belongs(row.uid);
  await putOutbox(row);
  // Do not await Firestore's offline commit in the UI. Its local timer
  // snapshot is immediate; reconciliation retains the interval on rejection.
  const delivery = deliverSavedOperation(row).catch((): TimerDelivery => {
    addError(
      "Your timer operation is saved on this device and will retry when you reconnect.",
    );
    return "pending";
  });
  return { delivery };
}

// Acceptance is durable intent, not proof that a remote timer has stopped.
// Wait for the worker's result before suggesting an online reading duration.
export function waitForTimerStop(
  uid: string,
  operationId: string,
  signal: AbortSignal,
  delivery?: Promise<TimerDelivery>,
): Promise<TimerInterval | null> {
  belongs(uid);
  if (!navigator.onLine || signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let done = false;
    let stopResult = () => {};
    let stopQueue = () => {};
    const finish = (interval: TimerInterval | null, error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      stopResult();
      stopQueue();
      window.removeEventListener("offline", pending);
      signal.removeEventListener("abort", pending);
      if (error !== undefined) reject(error);
      else resolve(interval);
    };
    const pending = () => finish(null);
    const timeout = setTimeout(pending, 15000);
    void delivery?.then((status) => {
      if (status === "rejected")
        finish(
          null,
          new Error(
            "The stop was refused. Open Time tracking in settings to recover the saved operation before adding reading time.",
          ),
        );
    });
    window.addEventListener("offline", pending);
    signal.addEventListener("abort", pending);
    stopResult = onSnapshot(
      doc(db, "users", uid, "timeTrackingResults", operationId),
      (snap) => {
        if (!snap.exists()) return;
        try {
          belongs(uid);
          const interval: unknown = snap.get("interval");
          if (interval !== undefined) {
            finish(decodeTimerInterval(interval));
            return;
          }
          // Reader compatibility with receipts saved before interval projection.
          const response = decodeTimeTrackingResponse(snap.get("response"));
          if (
            response?.ok &&
            "entry" in response.result &&
            response.result.entry.endTime !== null
          )
            finish({
              start: new Date(response.result.entry.startTime).toISOString(),
              end: new Date(response.result.entry.endTime).toISOString(),
            });
        } catch (error) {
          finish(null, error);
        }
      },
      (error) => finish(null, error),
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
            );
        } catch (error) {
          finish(null, error);
        }
      },
      (error) => finish(null, error),
    );
  });
}
async function deliverSavedOperation(
  row: OutboxRecord,
): Promise<TimerDelivery> {
  return sendRow(row)
    .then(async () => {
      if (navigator.onLine && (await accepted(row)))
        await removeOutbox(row.uid, row.id);
      return "accepted" as const;
    })
    .catch(async (error: unknown) => {
      if (permanent(error)) {
        if (navigator.onLine && (await accepted(row))) {
          await removeOutbox(row.uid, row.id);
          return "accepted" as const;
        } else {
          await putOutbox({
            ...row,
            state: "recovery",
            errorCode: error instanceof FirebaseError ? error.code : "rejected",
          });
          addError(
            "Your timer operation was saved for recovery. Open Time tracking in settings.",
          );
          return "rejected" as const;
        }
      } else {
        addError(
          "Your timer operation is saved on this device and will retry when you reconnect.",
        );
        return "pending" as const;
      }
    });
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
      try {
        await sendRow(row);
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
      if (await accepted(row)) await removeOutbox(uid, row.id);
    }
  });
}
// Threeggle refuses a start whose expectedRunning no longer matches its
// running activity, atomically and with that activity in the receipt. The
// accept callable records the receipt before it returns, so a start it
// accepted reads it here: the running activity when the start was refused
// as running_changed, otherwise null.
export async function refusedStart(
  uid: string,
  operationId: string,
): Promise<{ current: TimeTrackingEntry | null } | null> {
  belongs(uid);
  const result = await getDocFromServer(
    doc(db, "users", uid, "timeTrackingResults", operationId),
  );
  if (!result.exists() || result.get("response") === undefined) return null;
  const response = decodeTimeTrackingResponse(result.get("response"));
  if (response.ok || response.error.code !== "running_changed") return null;
  const details = response.error.details;
  if (details === undefined || !("current" in details))
    throw new Error("Threeggle refused the start without its running activity.");
  return { current: details.current };
}
export function pendingOperation(
  uid: string,
  intent: TimerIntent,
  method: OutboxRecord["method"],
  timer: TimerV2 | null = null,
  expectedRunning: OutboxRecord["expectedRunning"] = null,
): OutboxRecord {
  return {
    uid,
    id: intent.operationId,
    intent,
    timer,
    method,
    expectedRunning,
    sourceId: null,
    correctedProjectId: null,
    state: "pending",
    errorCode: null,
  };
}
