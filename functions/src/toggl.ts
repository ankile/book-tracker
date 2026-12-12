import {activateConnection} from "./timeTrackingConnections";
import {effectiveConnection} from "../../shared/timeTracking";
import {requireVerifiedUid} from "./callerGuards";
import * as functions from "firebase-functions/v1";
import {getFirestore} from "firebase-admin/firestore";
import {CALLABLE_MAX_INSTANCES, FUNCTIONS_RUNTIME_SERVICE_ACCOUNT} from "./runtime";
import {assertLiveAccount} from "./callerGuards";
import {decodeEmptyCallableRequest, decodeSaveTokenRequest} from "./decoders";

const db = getFirestore();

// Integration credentials live in the `secrets` Firestore database
// (SEC-004/SEC-097): a separate database because Firestore IAM has no
// collection scoping, and publicweb-runtime's read role is conditioned to
// the default database, so the internet-facing renderer's identity cannot
// reach this store at all. Client rules on the secrets database deny
// everything; only these functions and the operator scripts touch it.
// users/{uid}.toggl keeps a status-only mirror {workspaceId, projectId,
// connectedAt} for the Me page and the togglQueue create gate — never the
// token, which used to sit in the owner-readable user document and every
// device's IndexedDB mirror.
//
// The v1 timer functions (start, stop, clearstopping and the togglQueue
// sync trigger) were retired once no v1 timer or queue state remained
// (toggl-v1-audit.ts); every timer runs through timetracking-* since
// 2026-09-14.

const invalidArgument = (message: string): never => {
  throw new functions.https.HttpsError("invalid-argument", message);
};

function requireUid(context: functions.https.CallableContext): string {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Must be signed in.",
    );
  }
  return context.auth.uid;
}

exports.savetoken = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
  })
  .https.onCall(async (data: unknown, context) => {
    const uid = requireUid(context);
    const {token} = decodeSaveTokenRequest(data, invalidArgument);

    requireVerifiedUid(context);
    const connection = await activateConnection(uid, {provider: "toggl", token, expectedRevision: "legacy", legacyInitialize: true});
    if (connection.provider !== "toggl") throw new Error("Expected a Toggl connection.");
    return {workspaceId: connection.workspaceId, projectId: connection.projectId};
  });

// The stored token is a live credential for the user's whole Toggl
// account, and users/{uid} is read-only to its owner, so without this the
// only way to withdraw it was an operator with the Admin SDK. Clearing the
// copy does not invalidate the credential at Toggl — the UI says so.
exports.cleartoken = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
  })
  .https.onCall(async (data: unknown, context) => {
    const uid = requireUid(context);
    decodeEmptyCallableRequest(data, invalidArgument);
    requireVerifiedUid(context);
    const user = await db.doc(`users/${uid}`).get();
    assertLiveAccount(user.exists, user.get("deletedAt"));
    const connection = effectiveConnection(user.data());
    if (connection.provider !== "toggl") throw new functions.https.HttpsError("failed-precondition", "Toggl is not the selected app.");
    await activateConnection(uid, {provider: "none", expectedRevision: connection.revision});
    return {cleared: true};
  });
