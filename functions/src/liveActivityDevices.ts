import {FieldValue, getFirestore} from "firebase-admin/firestore";
import type {DocumentReference, DocumentSnapshot} from "firebase-admin/firestore";
import {logger} from "firebase-functions/logger";
import {takeColdStart} from "./phaseTiming";
import {deadToken} from "./liveActivityApns";
import type {ApnsPush, ApnsTransport} from "./liveActivityApns";
import {
  decodeBookForActivity,
  decodeDeviceRecord,
  deviceSecretMatches,
  endPayload,
  hashDeviceSecret,
  newDeviceSecret,
  shownTimerId,
  startPayload,
  timerEnded,
} from "./liveActivityProtocol";
import type {Environment, LiveActivityReport} from "./liveActivityProtocol";
import {decodeClaimV2} from "../../shared/timeTracking";

// The Firestore half of the Live Activity backend (docs/ios-live-activity.md,
// "Registration callable", "Report endpoint", "Device record", "Sync
// trigger"). Device records live in the deny-all secrets database; the
// claim and the book live in the default database. The two databases share
// no transaction, so each side writes first and reads the other second (see
// applyReport), which leaves no interleaving where a shown activity is
// missed by both.

const db = getFirestore();
const secrets = getFirestore("secrets");

// The phone that starts a timer reports that it already shows it; this is
// how long the trigger gives it before pushing a start to every device.
// With a remote provider the phone learns of its own timer from the same
// claim write that fires the trigger, and its report may meet a cold
// instance, so the wait is generous: losing it buzzes the phone that
// started the timer with a duplicate, while winning only delays the lock
// screen of a phone that did not.
export const START_PUSH_DELAY_MS = 6000;

export interface LiveActivityDeps {
  transport: ApnsTransport;
  wait: (_ms: number) => Promise<void>;
  now: () => number;
}

export function devicesRef(uid: string) {
  return secrets.collection(`liveActivityDevices/${uid}/devices`);
}

function claimRef(uid: string): DocumentReference {
  return db.doc(`users/${uid}/timerLifecycle/current`);
}

async function currentClaim(uid: string): Promise<unknown> {
  return (await claimRef(uid).get()).data();
}

// How long to wait before sending a push again after APNs answered that it
// did not take it for now (429, 500, 503). An answer means the push was not
// delivered, so sending again cannot start a second activity. A request
// that got no answer is not sent again: it may have been delivered.
export const PUSH_RETRY_DELAYS_MS = [1000, 3000];
const REFUSED_FOR_NOW = [429, 500, 503];

async function send(deps: LiveActivityDeps, push: ApnsPush) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await deps.transport(push);
    logger.info("liveactivity.push", {
      kind: push.kind,
      environment: push.environment,
      status: result.status,
      reason: result.reason,
    });
    if (!REFUSED_FOR_NOW.includes(result.status) || attempt === PUSH_RETRY_DELAYS_MS.length) return result;
    await deps.wait(PUSH_RETRY_DELAYS_MS[attempt]);
  }
}

export async function registerDevice(uid: string, deviceId: string): Promise<{secret: string}> {
  const secret = newDeviceSecret();
  await devicesRef(uid).doc(deviceId).set({
    secretHash: hashDeviceSecret(secret),
    environment: null,
    pushToStartToken: null,
    activities: {},
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return {secret};
}

// timerId is a decoded UUID, so the dotted path has exactly two segments.
function activityPath(timerId: string): string {
  return `activities.${timerId}`;
}

async function endActivity(
  deps: LiveActivityDeps,
  environment: Environment,
  updateToken: string | null,
  stoppedAtMs: number,
): Promise<boolean> {
  if (updateToken === null) return false;
  // A dead update token needs no removal here: every caller is dropping
  // the activity entry that held it, or never stored it.
  const result = await send(deps, {
    kind: "end",
    environment,
    token: updateToken,
    payload: endPayload(stoppedAtMs, deps.now()),
  });
  return result.status === 200;
}

// 204 or 401; a malformed body never gets this far (400 in the endpoint).
export async function applyReport(
  report: LiveActivityReport,
  deps: LiveActivityDeps,
  coldStart = takeColdStart(),
): Promise<204 | 401> {
  const startedAt = Date.now();
  const logReport = (
    status: 204 | 401,
    extra: {claimReadSkipped: boolean | null; lateCount: number; endedSinceCount: number},
  ) => {
    logger.info("liveactivity.report", {
      coldStart,
      status,
      unregister: report.unregister,
      activitiesCount: report.activities.length,
      endedCount: report.ended.length,
      hasPushToStartToken: report.pushToStartToken !== null,
      ...extra,
      durationMs: Date.now() - startedAt,
    });
  };
  const ref = devicesRef(report.uid).doc(report.deviceId);
  const snapshot = await ref.get();
  if (!snapshot.exists) {
    logReport(401, {claimReadSkipped: null, lateCount: 0, endedSinceCount: 0});
    return 401;
  }
  const device = decodeDeviceRecord(snapshot.data());
  if (!deviceSecretMatches(report.secret, device.secretHash)) {
    logReport(401, {claimReadSkipped: null, lateCount: 0, endedSinceCount: 0});
    return 401;
  }
  if (report.unregister) {
    await ref.delete();
    logReport(204, {claimReadSkipped: true, lateCount: 0, endedSinceCount: 0});
    return 204;
  }

  // An activity is kept unless the claim says its timer is over. One the
  // claim has not seen yet is kept too: the phone shows its own start
  // before that write lands, and ending it here would kill a running timer.
  // Skip the claim read when no activities are reported (token registration or ended-only).
  const claimReadSkipped = report.activities.length === 0;
  const claim = claimReadSkipped ? undefined : await currentClaim(report.uid);
  const late = report.activities.filter((activity) => timerEnded(claim, activity.timerId));
  const kept = report.activities.filter((activity) => !late.includes(activity));
  const fields: Record<string, unknown> = {
    environment: report.environment,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (report.pushToStartToken !== null) fields.pushToStartToken = report.pushToStartToken;
  for (const activity of kept) {
    fields[activityPath(activity.timerId)] = {
      updateToken: activity.updateToken,
      reportedAt: FieldValue.serverTimestamp(),
    };
  }
  for (const timerId of report.ended) fields[activityPath(timerId)] = FieldValue.delete();
  await ref.update(fields);

  // A push-started activity can report its token after its timer stopped:
  // end it now and keep nothing for it.
  const stoppedAtMs = deps.now();
  await Promise.all(late.map((activity) =>
    endActivity(deps, report.environment, activity.updateToken, stoppedAtMs)));

  // The entries above were written before this read. If the timer stopped
  // in between, the trigger may have listed the devices before the write
  // landed; ending it here as well closes that window (a second end push
  // for one activity is harmless).
  if (kept.length === 0) {
    logReport(204, {claimReadSkipped, lateCount: late.length, endedSinceCount: 0});
    return 204;
  }
  const claimAfter = await currentClaim(report.uid);
  const endedSince = kept.filter((activity) => timerEnded(claimAfter, activity.timerId));
  if (endedSince.length > 0) {
    await Promise.all(endedSince.map((activity) =>
      endActivity(deps, report.environment, activity.updateToken, deps.now())));
    await ref.update(Object.fromEntries(endedSince.map((activity) =>
      [activityPath(activity.timerId), FieldValue.delete()])));
  }
  logReport(204, {claimReadSkipped, lateCount: late.length, endedSinceCount: endedSince.length});
  return 204;
}

async function dropPushToStartToken(ref: DocumentReference, token: string): Promise<void> {
  // Only the token that failed: a fresh one may have been reported since.
  await secrets.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.exists && current.get("pushToStartToken") === token) {
      tx.update(ref, {pushToStartToken: null, updatedAt: FieldValue.serverTimestamp()});
    }
  });
}

type StartOutcome =
  | "none"
  | "skipped_no_devices"
  | "stopped_during_wait"
  | "already_shown"
  | "no_push_token"
  | "pushed"
  | "push_rejected";

interface StartSummary {
  outcome: StartOutcome;
  deviceCount: number;
  attemptedCount: number;
  pushedCount: number;
  rejectedCount: number;
}

const EMPTY_START: StartSummary = {
  outcome: "none",
  deviceCount: 0,
  attemptedCount: 0,
  pushedCount: 0,
  rejectedCount: 0,
};

async function startTimer(
  uid: string,
  timerId: string,
  deps: LiveActivityDeps,
): Promise<StartSummary> {
  // Web-only accounts have no registered iOS devices; skip the 6 s wait.
  const anyDevice = await devicesRef(uid).limit(1).get();
  if (anyDevice.empty) return {...EMPTY_START, outcome: "skipped_no_devices"};
  await deps.wait(START_PUSH_DELAY_MS);
  const claimSnapshot = await claimRef(uid).get();
  if (shownTimerId(claimSnapshot.data()) !== timerId) {
    return {...EMPTY_START, outcome: "stopped_during_wait"};
  }
  const claim = decodeClaimV2(claimSnapshot.data());
  if (claim.state !== "active") throw new Error("A shown timer must be an active claim.");
  const [bookSnapshot, devices] = await Promise.all([
    db.doc(`users/${uid}/books/${claim.bookId}`).get(),
    devicesRef(uid).get(),
  ]);
  const book = decodeBookForActivity(bookSnapshot.data());
  const attributes = {
    timerId,
    bookId: claim.bookId,
    title: book.title,
    currentPage: book.currentPage,
    pageCount: book.pageCount,
    startedAtMs: Date.parse(claim.timer.start),
  };
  let shownCount = 0;
  let attemptedCount = 0;
  let pushedCount = 0;
  await Promise.all(devices.docs.map(async (snapshot: DocumentSnapshot) => {
    const device = decodeDeviceRecord(snapshot.data());
    if (timerId in device.activities) {
      shownCount += 1;
      return;
    }
    const token = device.pushToStartToken;
    if (token === null || device.environment === null) return;
    attemptedCount += 1;
    const result = await send(deps, {
      kind: "start",
      environment: device.environment,
      token,
      payload: startPayload(attributes, deps.now()),
    });
    if (result.status === 200) pushedCount += 1;
    if (deadToken(result)) await dropPushToStartToken(snapshot.ref, token);
  }));
  const outcome: StartOutcome = pushedCount > 0 ? "pushed"
    : attemptedCount > 0 ? "push_rejected"
      : shownCount > 0 ? "already_shown" : "no_push_token";
  return {
    outcome,
    deviceCount: devices.size,
    attemptedCount,
    pushedCount,
    rejectedCount: attemptedCount - pushedCount,
  };
}

async function endTimer(
  uid: string,
  timerId: string,
  stoppedAtMs: number,
  deps: LiveActivityDeps,
): Promise<{endedCount: number; endPushedCount: number}> {
  const devices = await devicesRef(uid).get();
  let endedCount = 0;
  let endPushedCount = 0;
  await Promise.all(devices.docs.map(async (snapshot: DocumentSnapshot) => {
    const device = decodeDeviceRecord(snapshot.data());
    const activity = device.activities[timerId];
    if (activity === undefined) return;
    endedCount += 1;
    if (device.environment !== null) {
      if (await endActivity(deps, device.environment, activity.updateToken, stoppedAtMs)) {
        endPushedCount += 1;
      }
    }
    await snapshot.ref.update({[activityPath(timerId)]: FieldValue.delete()});
  }));
  return {endedCount, endPushedCount};
}

// The sync trigger's whole decision, from the claim before and after a
// write. stoppedAtMs is when the claim stopped showing the old timer.
export async function syncClaimChange(
  uid: string,
  before: unknown,
  after: unknown,
  stoppedAtMs: number,
  deps: LiveActivityDeps,
  coldStart = takeColdStart(),
): Promise<void> {
  const previous = shownTimerId(before);
  const next = shownTimerId(after);
  if (previous === next) return;
  const startedAt = Date.now();
  const ended = previous !== null
    ? await endTimer(uid, previous, stoppedAtMs, deps)
    : {endedCount: 0, endPushedCount: 0};
  const started = next !== null ? await startTimer(uid, next, deps) : EMPTY_START;
  logger.info("liveactivity.sync", {
    coldStart,
    endedPrevious: previous !== null,
    endedCount: ended.endedCount,
    endPushedCount: ended.endPushedCount,
    startedNext: next !== null,
    startOutcome: started.outcome,
    deviceCount: started.deviceCount,
    attemptedCount: started.attemptedCount,
    pushedCount: started.pushedCount,
    rejectedCount: started.rejectedCount,
    durationMs: Date.now() - startedAt,
  });
}
