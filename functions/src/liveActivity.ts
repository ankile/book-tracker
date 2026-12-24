import * as functions from "firebase-functions/v1";
import {logger} from "firebase-functions/logger";
import {takeColdStart} from "./phaseTiming";
import {getFirestore} from "firebase-admin/firestore";
import {requireLiveUser, requireVerifiedUid} from "./callerGuards";
import {consumeQuota} from "./quota";
import {DataDecodeError} from "./decoders";
import {applyReport, registerDevice} from "./liveActivityDevices";
import {decodeLiveActivityReport, decodeRegisterDeviceRequest} from "./liveActivityProtocol";
import {APNS_SECRETS, liveActivityDeps} from "./liveActivityRuntime";
import {
  CALLABLE_MAX_INSTANCES,
  FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
} from "./runtime";

// The iPhone Live Activity gen1 endpoints: liveactivity-registerdevice and
// liveactivity-report (docs/ios-live-activity.md). The gen2 Firestore trigger
// liveactivity-sync lives in liveActivitySync.ts so gen1 invocations do not
// load firebase-functions/v2.

const REGISTRATIONS_PER_WINDOW = 20;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;

exports.registerdevice = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
    memory: "1GB",
  })
  .https.onCall(async (data: unknown, context) => {
    const coldStart = takeColdStart();
    const startedAt = Date.now();
    const uid = requireVerifiedUid(context);
    const request = decodeOrNull(decodeRegisterDeviceRequest, data);
    if (request === null) {
      throw new functions.https.HttpsError("invalid-argument", "Invalid device registration.");
    }
    await requireLiveUser(uid);
    const quota = await consumeQuota(
      getFirestore(),
      `users/${uid}/functionQuotas/liveActivityRegistration`,
      REGISTRATIONS_PER_WINDOW,
      REGISTRATION_WINDOW_MS,
    );
    if (!quota.granted) {
      throw new functions.https.HttpsError(
        "resource-exhausted",
        "Too many device registrations. Try again later.",
      );
    }
    const result = await registerDevice(uid, request.deviceId);
    logger.info("liveactivity.register_device", {coldStart, durationMs: Date.now() - startedAt});
    return result;
  });

// Request bodies are the boundary where a decode failure is an answer
// (invalid-argument, 400) rather than a crash.
function decodeOrNull<T>(decode: (_value: unknown) => T, value: unknown): T | null {
  try {
    return decode(value);
  } catch (error) {
    if (error instanceof DataDecodeError) return null;
    throw error;
  }
}

// Called by the native shell, often in the background with no page loaded:
// no Firebase session, no App Check and no CORS. The device secret in the
// body is the only credential.
exports.report = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: 5,
    timeoutSeconds: 30,
    memory: "1GB",
    secrets: APNS_SECRETS,
  })
  .https.onRequest(async (request, response) => {
    const coldStart = takeColdStart();
    if (request.method !== "POST") {
      response.status(405).end();
      return;
    }
    const report = decodeOrNull(decodeLiveActivityReport, request.body);
    if (report === null) {
      response.status(400).end();
      return;
    }
    response.status(await applyReport(report, liveActivityDeps(), coldStart)).end();
  });
