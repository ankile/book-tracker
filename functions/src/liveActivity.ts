import * as functions from "firebase-functions/v1";
import {logger} from "firebase-functions";
import {onDocumentWritten} from "firebase-functions/v2/firestore";
import {takeColdStart} from "./phaseTiming";
import {defineSecret} from "firebase-functions/params";
import {getFirestore} from "firebase-admin/firestore";
import {env} from "node:process";
import {setTimeout as delay} from "node:timers/promises";
import {requireLiveUser, requireVerifiedUid} from "./callerGuards";
import {consumeQuota} from "./quota";
import {DataDecodeError} from "./decoders";
import {emulatorApnsTransport, http2ApnsTransport} from "./liveActivityApns";
import type {ApnsTransport} from "./liveActivityApns";
import {applyReport, registerDevice, syncClaimChange} from "./liveActivityDevices";
import type {LiveActivityDeps} from "./liveActivityDevices";
import {decodeLiveActivityReport, decodeRegisterDeviceRequest} from "./liveActivityProtocol";
import {
  CALLABLE_MAX_INSTANCES,
  EVENT_INGRESS,
  FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
} from "./runtime";

// The iPhone Live Activity backend: liveactivity-registerdevice,
// liveactivity-report and liveactivity-sync (docs/ios-live-activity.md).

// The .p8 key (PEM text), its key id and the Apple team id.
const apnsAuthKey = defineSecret("APNS_AUTH_KEY");
const apnsKeyId = defineSecret("APNS_KEY_ID");
const apnsTeamId = defineSecret("APNS_TEAM_ID");
const APNS_SECRETS = [apnsAuthKey, apnsKeyId, apnsTeamId];

const REGISTRATIONS_PER_WINDOW = 20;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;

let transport: ApnsTransport | null = null;
function deps(): LiveActivityDeps {
  const emulator = env.FUNCTIONS_EMULATOR === "true";
  // Created on first use, inside a handler, where the secrets are bound;
  // one per instance so its HTTP/2 sessions and signed token are reused.
  transport ??= emulator ?
    emulatorApnsTransport :
    http2ApnsTransport(() => ({
      key: apnsAuthKey.value(),
      keyId: apnsKeyId.value(),
      teamId: apnsTeamId.value(),
    }));
  return {
    transport,
    // The emulator runs triggers one at a time and has no phone to wait
    // for: a real wait there only holds every other trigger up behind it.
    wait: (ms) => delay(emulator ? 0 : ms),
    now: Date.now,
  };
}

exports.registerdevice = functions
  .region("europe-west1")
  .runWith({
    serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
    maxInstances: CALLABLE_MAX_INSTANCES,
    enforceAppCheck: true,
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
    response.status(await applyReport(report, deps(), coldStart)).end();
  });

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
      deps(),
      coldStart,
    );
  },
);
