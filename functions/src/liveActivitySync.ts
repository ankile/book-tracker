import {onDocumentWritten} from "firebase-functions/v2/firestore";
import {takeColdStart} from "./phaseTiming";
import {syncClaimChange} from "./liveActivityDevices";
import {APNS_SECRETS, liveActivityDeps} from "./liveActivityRuntime";
import {
  EVENT_INGRESS,
  FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
} from "./runtime";

// Not redelivered: a redelivered start would re-push to every device that
// has not reported yet, and an end has already been delivered or was for a
// token that cannot take it. A push APNs refuses for now is sent again
// inside the one delivery. The shell reconciles from the page anyway.
exports.sync = onDocumentWritten(
  {
    document: "users/{uid}/timerLifecycle/current",
    region: "europe-west1",
    timeoutSeconds: 60,
    maxInstances: 5,
    memory: "512MiB",
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    ingressSettings: EVENT_INGRESS,
    secrets: APNS_SECRETS,
    retry: false,
  },
  async (event) => {
    const coldStart = takeColdStart();
    if (event.data === undefined) return;
    await syncClaimChange(
      event.params.uid,
      event.data.before.data(),
      event.data.after.data(),
      Date.parse(event.time),
      liveActivityDeps(),
      coldStart,
    );
  },
);
