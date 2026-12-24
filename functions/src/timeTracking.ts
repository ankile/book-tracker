import { phaseTimer, takeColdStart } from "./phaseTiming";
import * as functions from "firebase-functions/v1";
import {
  CALLABLE_MAX_INSTANCES,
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
  timerCredentialByRevision,
  warmCredentialStore,
} from "./timeTrackingConnections";
import {
  acceptAndDeliver,
  processTimerQueue,
} from "./timeTrackingQueue";
import type { RequestClock } from "./timeTrackingQueue";
import {
  acknowledgeTimerFailure,
  acknowledgeRecoveredReading,
  acknowledgeLegacyTogglFailure,
  clearReviewedTimer,
  retryAsNewExport,
  retryTimerOperation,
} from "./timeTrackingRecovery";
import { decodeConnection, decodeTimerIntent } from "../../shared/timeTracking";
import { isOperationId, wireRecord } from "../../shared/time-tracking-api";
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
// The clock evidence a call carries, as the server can trust it. A client
// sends the device time it sent the call at (sentAt), its own estimate of
// server clock minus device clock (clockOffset, from round trips: see
// src/lib/firebase/timerClock.ts) and its install id. Clients from before
// sentAt send none and are taken at their word, as before.
//
// Why the estimate is bounded by sentAt: with the device clock θ behind the
// server's (θ = server − device) and the call taking L ≥ 0 to arrive,
// receivedAt − sentAt = θ + L. So this call proves θ ≤ receivedAt − sentAt,
// and nothing about a lower bound: the latency is unknown. A slow call
// (a cold boot, a 20 s mobile network) inflates receivedAt − sentAt by its
// latency, and taking that as the offset would read latency as skew and
// move the tap to the call's arrival. The client's estimate comes from
// round trips with their latency removed (NTP's midpoint), so it is used,
// but never past the bound this call proves: a device cannot be further
// behind than receivedAt − sentAt. A stale estimate that claims more (the
// device clock moved since it was measured) falls back to that bound,
// which is then the best evidence there is. Without an estimate (no round
// trip finished yet on this device) the bound itself is used: it errs by
// this call's latency, within CLOCK_TOLERANCE_MS for an ordinary call.
function requestClock(data: unknown, receivedAt: number): RequestClock {
  const invalid = () =>
    new functions.https.HttpsError("invalid-argument", "Invalid clock.");
  if (!wireRecord(data)) return { offset: null, installId: null };
  if (data.installId !== undefined && !isOperationId(data.installId))
    throw invalid();
  const installId = data.installId === undefined ? null : data.installId;
  if (data.sentAt === undefined) {
    if (data.clockOffset !== undefined) throw invalid();
    return { offset: null, installId };
  }
  const sentAt = data.sentAt;
  if (
    typeof sentAt !== "number" ||
    !Number.isSafeInteger(sentAt) ||
    sentAt <= 0
  )
    throw invalid();
  const bound = receivedAt - sentAt;
  if (data.clockOffset === undefined) return { offset: bound, installId };
  const estimate = data.clockOffset;
  if (typeof estimate !== "number" || !Number.isSafeInteger(estimate))
    throw invalid();
  // A request may carry -0 (JSON.parse keeps it). `+ 0` makes it 0: the
  // Admin SDK stores -0 as a double, and a device that stops this timer
  // copies the start's offset into an acknowledgement the rules type as int.
  return { offset: Math.min(estimate, bound) + 0, installId };
}
// The server's side of a round trip: when the call arrived and when it is
// answered, so the client can take the server's processing time out of its
// measured round trip (timerClock.ts).
function clockReply(receivedAt: number): {
  clock: { receivedAt: number; repliedAt: number };
} {
  return { clock: { receivedAt, repliedAt: Date.now() } };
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
  coldStart: boolean,
): Promise<{ warm: true } | null> {
  if (!wireRecord(data) || data.warmup !== true) return null;
  const timing = phaseTimer("timetracking.warmup_timing", coldStart);
  const uid = requireVerifiedUid(context);
  await Promise.all([
    getFirestore().doc(`users/${uid}`).get(),
    warmCredentialStore(uid),
  ]);
  timing.mark("warm");
  timing.log({});
  return { warm: true };
}
exports.inspect = callable.https.onCall(async (data: unknown, context) => {
  const timing = phaseTimer("timetracking.inspect_timing");
  const uid = requireVerifiedUid(context),
    d = input(data);
  await connectionQuota(uid);
  timing.mark("quota");
  const inspected = await inspectThreeggle(text(d.token, 4096));
  timing.mark("remote");
  timing.log({ projectCount: inspected.projects.length });
  return inspected;
});
exports.connect = callable.https.onCall(async (data: unknown, context) => {
  const timing = phaseTimer("timetracking.connect_timing");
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
  timing.mark("activate");
  timing.log({ provider: d.provider, repair: d.repair === true });
  return { connection };
});
exports.context = callable.https.onCall(async (data: unknown, context) => {
  const coldStart = takeColdStart();
  const warm = await warmUp(data, context, coldStart);
  if (warm) return warm;
  const timing = phaseTimer("timetracking.context_timing", coldStart);
  const uid = requireVerifiedUid(context);
  const d = input(data);
  const hintedRevision =
    typeof d.revision === "string" &&
    d.revision.length > 0 &&
    d.revision.length <= 100 &&
    !d.revision.includes("/") &&
    d.revision !== "." &&
    d.revision !== ".." &&
    d.revision !== "legacy"
      ? d.revision
      : null;
  // When the client supplies its cached revision, overlap the user doc read
  // and secrets DB read in one round trip. Verification still runs against
  // the authoritative user document first, and a mismatch falls back cleanly.
  const [user, prefetchedToken] =
    hintedRevision !== null
      ? await Promise.all([
          getFirestore().doc(`users/${uid}`).get(),
          timerCredentialByRevision(uid, hintedRevision).catch(() => null),
        ])
      : [await getFirestore().doc(`users/${uid}`).get(), null];
  assertLiveAccount(user.exists, user.get("deletedAt"));
  const connection = decodeConnection(user.get("timeTracking"));
  if (connection.provider !== "threeggle")
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Threeggle is not connected.",
    );
  timing.mark("live");
  const token =
    hintedRevision !== null &&
    connection.revision === hintedRevision &&
    prefetchedToken !== null
      ? prefetchedToken
      : await timerCredential(uid, connection);
  timing.mark("credential");
  if (!token)
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Repair your Threeggle credential in settings.",
    );
  const inspected = await inspectThreeggle(
    token,
    d.includeProjects !== false,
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
// Both answers carry the server's clock (clockReply), from which the client
// measures its offset for later calls and for timer stops it can only write
// as an offline batch, which the server cannot time itself.
exports.accept = callable.https.onCall(async (data: unknown, context) => {
  const coldStart = takeColdStart();
  const receivedAt = Date.now();
  const clock = requestClock(data, receivedAt);
  const warm = await warmUp(data, context, coldStart);
  if (warm) return { ...warm, ...clockReply(receivedAt) };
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
  const delivery = await acceptAndDeliver(uid, intent, expectedRunning, clock, coldStart);
  return {
    accepted: true,
    operationId: intent.operationId,
    ...clockReply(receivedAt),
    ...(delivery === null ? {} : { delivery }),
  };
});
exports.retry = callable.https.onCall(async (data: unknown, context) => {
  const coldStart = takeColdStart();
  const uid = requireVerifiedUid(context),
    id = operation(input(data).operationId);
  await retryTimerOperation(uid, id);
  await processTimerQueue(uid, id, undefined, coldStart);
  return { accepted: true };
});
exports.replace = callable.https.onCall(async (data: unknown, context) => {
  const coldStart = takeColdStart();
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
  await processTimerQueue(uid, intent.operationId, undefined, coldStart);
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
  const coldStart = takeColdStart();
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
    await processTimerQueue(uid, row.id, undefined, coldStart);
    processed++;
  }
  return { processed };
});
