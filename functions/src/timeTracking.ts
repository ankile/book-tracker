import { phaseTimer } from "./phaseTiming";
import * as functions from "firebase-functions/v1";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import {
  CALLABLE_MAX_INSTANCES,
  EVENT_INGRESS,
  FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
} from "./runtime";
import {
  assertLiveAccount,
  requireVerifiedUid,
  requireLiveUser,
} from "./callerGuards";
import {
  activateConnection,
  connectionQuota,
  inspectThreeggle,
  timerCredential,
  warmCredentialStore,
} from "./timeTrackingConnections";
import {
  acceptAndDeliver,
  leaseReleased,
  processTimerQueue,
} from "./timeTrackingQueue";
import {
  acknowledgeTimerFailure,
  acknowledgeRecoveredReading,
  acknowledgeLegacyTogglFailure,
  clearReviewedTimer,
  retryAsNewExport,
  retryTimerOperation,
} from "./timeTrackingRecovery";
import { decodeConnection, decodeTimerIntent } from "./shared/timeTracking";
import { isOperationId, wireRecord } from "./shared/time-tracking-api";
import { getFirestore } from "firebase-admin/firestore";

// Every callable here sits behind a reader's tap. gen1 ties CPU to memory:
// 256 MB runs at 400 MHz, 1 GB at 1.4 GHz, which shortens the ~2 s cold
// boot (mostly loading firebase-admin) and every request's CPU work. At one
// reader's volume this stays inside the free tier.
const callable = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
    timeoutSeconds: 120,
    memory: "1GB",
  });
function input(value: unknown): Record<string, unknown> {
  if (!wireRecord(value))
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Expected an object.",
    );
  return value;
}
function text(value: unknown, max = 500): string {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Invalid text field.",
    );
  return value;
}
// Server clock minus the device clock a call was sent at (its `sentAt`, ms
// since the epoch), so a device running behind or ahead cannot move the
// times the server sends to a provider. Clients from before sentAt send
// none and are taken at their word, as before.
function clockOffset(data: unknown, receivedAt: number): number | null {
  if (!wireRecord(data) || data.sentAt === undefined) return null;
  const sentAt = data.sentAt;
  if (
    typeof sentAt !== "number" ||
    !Number.isSafeInteger(sentAt) ||
    sentAt <= 0
  )
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Invalid send time.",
    );
  return receivedAt - sentAt;
}
function operation(value: unknown): string {
  if (!isOperationId(value))
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Invalid operation ID.",
    );
  return value;
}
// A reader-visible timer list starts the start/stop callables before the
// tap, so the ~2 s instance boot and the first channel setup of both
// Firestore databases (default and secrets) are already paid. It reads
// only the caller's own user document and credential parent.
async function warmUp(
  data: unknown,
  context: functions.https.CallableContext,
): Promise<{ warm: true } | null> {
  if (!wireRecord(data) || data.warmup !== true) return null;
  const uid = requireVerifiedUid(context);
  await Promise.all([
    getFirestore().doc(`users/${uid}`).get(),
    warmCredentialStore(uid),
  ]);
  return { warm: true };
}
exports.inspect = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    d = input(data);
  await connectionQuota(uid);
  return inspectThreeggle(text(d.token, 4096));
});
exports.connect = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    d = input(data);
  if (
    d.provider !== "none" &&
    d.provider !== "toggl" &&
    d.provider !== "threeggle"
  )
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Invalid provider.",
    );
  if (
    d.projectId !== undefined &&
    typeof d.projectId !== "string" &&
    typeof d.projectId !== "number"
  )
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Invalid project.",
    );
  const connection = await activateConnection(uid, {
    provider: d.provider,
    expectedRevision: text(d.expectedRevision, 100),
    ...(d.token === undefined ? {} : { token: text(d.token, 4096) }),
    ...(d.projectId === undefined ? {} : { projectId: d.projectId }),
    repair: d.repair === true,
  });
  return { connection };
});
exports.context = callable.https.onCall(async (data: unknown, context) => {
  const warm = await warmUp(data, context);
  if (warm) return warm;
  const timing = phaseTimer("timetracking.context_timing");
  const uid = requireVerifiedUid(context);
  const user = await getFirestore().doc(`users/${uid}`).get();
  assertLiveAccount(user.exists, user.get("deletedAt"));
  const connection = decodeConnection(user.get("timeTracking"));
  if (connection.provider !== "threeggle")
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Threeggle is not connected.",
    );
  timing.mark("live");
  const token = await timerCredential(uid, connection);
  timing.mark("credential");
  if (!token)
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Repair your Threeggle credential in settings.",
    );
  const inspected = await inspectThreeggle(
    token,
    input(data).includeProjects !== false,
  );
  if (
    inspected.context.serviceId !== connection.serviceId ||
    inspected.context.accountId !== connection.accountId
  )
    throw new functions.https.HttpsError(
      "failed-precondition",
      "The remote identity changed. Repair your connection.",
    );
  timing.mark("remote");
  timing.log({});
  return inspected;
});
// Both answers carry the measured clock offset when the call sent its
// device time: the client keeps it for timer stops it can only write as an
// offline batch, which the server cannot time itself.
exports.accept = callable.https.onCall(async (data: unknown, context) => {
  const offset = clockOffset(data, Date.now());
  const measured = offset === null ? {} : { clockOffset: offset };
  const warm = await warmUp(data, context);
  if (warm) return { ...warm, ...measured };
  const uid = requireVerifiedUid(context),
    d = input(data),
    intent = decodeTimerIntent(d.intent);
  let expectedRunning: { key: string; version: string } | null = null;
  if (d.expectedRunning !== undefined && d.expectedRunning !== null) {
    const running = input(d.expectedRunning);
    expectedRunning = {
      key: text(running.key, 256),
      version: text(running.version, 256),
    };
  }
  await acceptAndDeliver(uid, intent, expectedRunning, offset);
  return { accepted: true, operationId: intent.operationId, ...measured };
});
exports.retry = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    id = operation(input(data).operationId);
  await retryTimerOperation(uid, id);
  await processTimerQueue(uid, id);
  return { accepted: true };
});
exports.replace = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    d = input(data);
  if (d.reviewed !== true)
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Review the replacement interval first.",
    );
  const intent = decodeTimerIntent(d.intent);
  await retryAsNewExport(
    uid,
    operation(d.sourceOperationId),
    intent,
    d.correctedProjectId === undefined ? undefined : text(d.correctedProjectId),
  );
  await processTimerQueue(uid, intent.operationId);
  return { accepted: true };
});
exports.clear = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    d = input(data);
  if (d.remoteChecked !== true)
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Check the remote timer before clearing it.",
    );
  await clearReviewedTimer(uid, decodeTimerIntent(d.intent));
  return { accepted: true };
});
exports.acknowledgelegacy = callable.https.onCall(
  async (data: unknown, context) => {
    const uid = requireVerifiedUid(context),
      d = input(data);
    if (d.remoteChecked !== true)
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Check the remote outcome first.",
      );
    const id = text(d.queueId, 600);
    if (id.includes("/") || id === "." || id === "..")
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Invalid queue ID.",
      );
    await acknowledgeLegacyTogglFailure(uid, id);
    return { accepted: true };
  },
);
// timeoutSeconds covers waiting out a full 180 s lease and then one
// delivery, including Toggl's 429 backoff on this queue path.
// Invariant: 540 s lets a worker here outlive its own 180 s lease, so
// another worker can reclaim the row and send the same request while this
// one is still mid-request. That is safe only because every request on the
// reclaimable path is idempotent (Threeggle writes carry requestId, Toggl
// stops target one entry by id, and an ambiguous Toggl POST is marked
// outcome-unknown before it is sent, so it is never reclaimed), and the
// record transaction is fenced on claimedAt/attempts, so the late worker's
// outcome is dropped. Never add a non-idempotent request to a reclaimable
// row; give it an outcome-unknown marker first, as the POST has.
exports.syncqueue = onDocumentWritten(
  {
    document: "users/{uid}/timeTrackingQueue/{operationId}",
    region: "europe-west1",
    timeoutSeconds: 540,
    maxInstances: 5,
    concurrency: 1,
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    ingressSettings: EVENT_INGRESS,
    retry: true,
  },
  async (event) => {
    const status: unknown = event.data?.after.get("status");
    if (
      !event.data?.after.exists ||
      (status !== "pending" && status !== "processing")
    )
      return;
    const ref = getFirestore().doc(
      `users/${event.params.uid}/timeTrackingQueue/${event.params.operationId}`,
    );
    const claimedAt: unknown = event.data.after.get("claimedAt");
    if (
      status === "processing" &&
      typeof claimedAt === "number" &&
      claimedAt > Date.now() - 180000
    ) {
      // An accepted operation is claimed by its callable in the creating
      // transaction, and a queue worker's own claim write lands here too.
      // Watch the row, without a claim transaction, until that worker
      // finishes (usually about a second) or its lease runs out. A worker
      // that died leaves an expired lease, which processTimerQueue below
      // reclaims; if this delivery dies while waiting, Eventarc redelivers
      // it. So the row is never acknowledged while still open.
      const leased = await leaseReleased(ref, claimedAt);
      if (
        !leased.exists ||
        leased.get("resolution") ||
        leased.get("successorId") ||
        !["pending", "processing"].includes(leased.get("status"))
      )
        return;
    }
    await requireLiveUser(event.params.uid);
    await processTimerQueue(event.params.uid, event.params.operationId);
    const current = await ref.get();
    if (
      current.exists &&
      !current.get("resolution") &&
      !current.get("successorId") &&
      ["pending", "processing"].includes(current.get("status"))
    ) {
      // Keep Eventarc delivery alive across retry windows, including when
      // the browser closes. Worker leases and retryAt prevent early sends.
      throw new Error(
        "Timer operation is awaiting its retry window or active worker.",
      );
    }
  },
);

exports.acknowledge = callable.https.onCall(async (data: unknown, context) => {
  const uid = requireVerifiedUid(context),
    d = input(data);
  if (d.readingChecked === true) {
    await acknowledgeRecoveredReading(uid, operation(d.operationId));
    return { accepted: true };
  }
  if (d.remoteChecked !== true)
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Check the remote outcome first.",
    );
  await acknowledgeTimerFailure(uid, operation(d.operationId));
  return { accepted: true };
});

exports.sweep = callable.https.onCall(async (_data: unknown, context) => {
  const uid = requireVerifiedUid(context);
  const [, rows] = await Promise.all([
    requireLiveUser(uid),
    getFirestore()
      .collection(`users/${uid}/timeTrackingQueue`)
      .where("status", "in", ["pending", "processing"])
      .limit(60)
      .get(),
  ]);
  let processed = 0;
  for (const row of rows.docs) {
    const retryAt: unknown = row.get("retryAt"),
      claimedAt: unknown = row.get("claimedAt");
    if (typeof retryAt === "number" && retryAt > Date.now()) continue;
    if (
      row.get("status") === "processing" &&
      typeof claimedAt === "number" &&
      claimedAt > Date.now() - 180000
    )
      continue;
    await processTimerQueue(uid, row.id);
    processed++;
  }
  return { processed };
});
