import {getFirestore} from "firebase-admin/firestore";
import {onDocumentWritten} from "firebase-functions/v2/firestore";
import {requireLiveUser} from "./callerGuards";
import {takeColdStart} from "./phaseTiming";
import {
  EVENT_INGRESS,
  FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
} from "./runtime";
import {leaseReleased, processTimerQueue} from "./timeTrackingQueue";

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
    memory: "512MiB",
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    ingressSettings: EVENT_INGRESS,
    retry: true,
  },
  async (event) => {
    const coldStart = takeColdStart();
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
      // When the claim is already >400 ms old, the inline callable has usually
      // finished before Eventarc delivered this event; a point read avoids
      // opening a gRPC onSnapshot stream just to observe a settled row.
      let needsLeaseWait = true;
      if (Date.now() - claimedAt > 400) {
        const snapshot = await ref.get();
        if (
          !snapshot.exists ||
          snapshot.get("resolution") ||
          snapshot.get("successorId") ||
          !["pending", "processing"].includes(snapshot.get("status"))
        )
          return;
        if (
          snapshot.get("status") !== "processing" ||
          snapshot.get("claimedAt") !== claimedAt
        ) {
          needsLeaseWait = false;
        }
      }
      if (needsLeaseWait) {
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
    }
    await requireLiveUser(event.params.uid);
    await processTimerQueue(event.params.uid, event.params.operationId, undefined, coldStart);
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
