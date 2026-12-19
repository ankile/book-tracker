import './setup.ts';
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { claimV2 } from "../shared/timeTracking.ts";
import type { TimerV2 } from "../shared/timeTracking.ts";

// Drives the Live Activity backend (functions/src/liveActivityDevices.ts and
// the liveactivity-report endpoint) against the Firestore emulator with a
// stub APNs transport and an injected start wait, so nothing reaches Apple
// and nothing sleeps.

const requireFunctions = createRequire(
  new URL("../functions/package.json", import.meta.url),
);
// The endpoint wrapper picks its transport on first use; the emulator one
// never opens a connection.
process.env.FUNCTIONS_EMULATOR = "true";
const functionsBundle = requireFunctions("./lib/functions/src") as {
  liveactivity: {
    report: (request: unknown, response: unknown) => Promise<void>;
  };
};
const { getFirestore } = requireFunctions(
  "firebase-admin/firestore",
) as typeof import("firebase-admin/firestore");
type Push = {
  kind: "start" | "end";
  environment: "development" | "production";
  token: string;
  payload: { aps: Record<string, unknown> };
};
type Result = { status: number; reason: string | null };
type Deps = {
  transport: (push: Push) => Promise<Result>;
  wait: (ms: number) => Promise<void>;
  now: () => number;
};
const devices = requireFunctions("./lib/functions/src/liveActivityDevices") as {
  START_PUSH_DELAY_MS: number;
  PUSH_RETRY_DELAYS_MS: number[];
  registerDevice: (uid: string, deviceId: string) => Promise<{ secret: string }>;
  applyReport: (report: unknown, deps: Deps) => Promise<204 | 401>;
  syncClaimChange: (
    uid: string,
    before: unknown,
    after: unknown,
    stoppedAtMs: number,
    deps: Deps,
  ) => Promise<void>;
};
const { decodeLiveActivityReport } = requireFunctions(
  "./lib/functions/src/liveActivityProtocol",
) as { decodeLiveActivityReport: (value: unknown) => unknown };

const db = getFirestore();
const secrets = getFirestore("secrets");
const uid = `liveactivity${randomUUID().replaceAll("-", "")}`;
const user = db.doc(`users/${uid}`);
const claim = user.collection("timerLifecycle").doc("current");
const deviceRecords = secrets.collection(`liveActivityDevices/${uid}/devices`);
const NOW = Date.parse("2026-12-10T10:00:00.000Z");
const START = "2026-12-10T09:59:00.000Z";
const PUSH_TOKEN = "ab".repeat(80);
const OTHER_PUSH_TOKEN = "ef".repeat(80);
const UPDATE_TOKEN = "cd".repeat(32);

let pushes: Push[] = [];
let answers = new Map<string, Result>();
// Answers given first, one per send, before `answers` applies.
let answersInOrder = new Map<string, Result[]>();
let duringWait: (() => Promise<void>) | null = null;
let waits: number[] = [];
const deps: Deps = {
  transport: async (push) => {
    pushes.push(push);
    return answersInOrder.get(push.token)?.shift() ?? answers.get(push.token) ?? { status: 200, reason: null };
  },
  wait: async (ms) => {
    waits.push(ms);
    await duringWait?.();
  },
  now: () => NOW,
};

function timer(timerId: string): TimerV2 {
  return {
    version: 2,
    timerId,
    operationId: randomUUID(),
    connection: { provider: "none", revision: "revision-a" },
    state: "local",
    start: START,
    claimedAt: Date.parse(START),
    remote: null,
    queueId: null,
    errorCode: null,
  };
}
const idle = { version: 2, state: "idle", cleared: null };
const active = (timerId: string) => claimV2("book", timer(timerId));
const cleared = (timerId: string) => ({
  version: 2, state: "idle", cleared: { bookId: "book", timerId, operationId: randomUUID() },
});

async function device(
  environment: "development" | "production",
  fields: { pushToStartToken?: string; activities?: { timerId: string; updateToken: string | null }[] },
) {
  const deviceId = randomUUID();
  const { secret } = await devices.registerDevice(uid, deviceId);
  const report = {
    v: 1, uid, deviceId, secret, environment,
    ...(fields.pushToStartToken ? { pushToStartToken: fields.pushToStartToken } : {}),
    ...(fields.activities ? { activities: fields.activities } : {}),
  };
  assert.equal(await devices.applyReport(decodeLiveActivityReport(report), deps), 204);
  return { deviceId, secret, ref: deviceRecords.doc(deviceId) };
}

const report = (body: Record<string, unknown>) =>
  devices.applyReport(decodeLiveActivityReport({ v: 1, uid, environment: "production", ...body }), deps);

beforeEach(async () => {
  await db.recursiveDelete(user);
  await secrets.recursiveDelete(secrets.doc(`liveActivityDevices/${uid}`));
  await user.set({ uid, email: "live@example.test" });
  await user.collection("books").doc("book").set({
    title: "Middlemarch",
    currentPage: 120,
    pageCount: 880,
    activeTimer: null,
  });
  await claim.set(idle);
  pushes = [];
  answers = new Map();
  answersInOrder = new Map();
  duringWait = null;
  waits = [];
});

after(async () => {
  await db.recursiveDelete(user);
  await secrets.recursiveDelete(secrets.doc(`liveActivityDevices/${uid}`));
});

test("registration stores only the secret's hash and a fresh record", async () => {
  const deviceId = randomUUID();
  const { secret } = await devices.registerDevice(uid, deviceId);
  const stored = (await deviceRecords.doc(deviceId).get()).data();
  assert.ok(stored);
  assert.equal(JSON.stringify(stored).includes(secret), false);
  assert.deepEqual(
    { ...stored, createdAt: null, updatedAt: null },
    {
      secretHash: stored.secretHash,
      environment: null,
      pushToStartToken: null,
      activities: {},
      createdAt: null,
      updatedAt: null,
    },
  );
  // Re-registering replaces the record and the old secret stops working.
  const second = await devices.registerDevice(uid, deviceId);
  assert.equal(await report({ deviceId, secret }), 401);
  assert.equal(await report({ deviceId, secret: second.secret }), 204);
});

test("a timer started elsewhere sends one start push, after the wait, only to devices that do not show it", async () => {
  const timerId = randomUUID();
  const lockScreen = await device("development", { pushToStartToken: PUSH_TOKEN });
  await device("production", {}); // no push-to-start token
  await claim.set(active(timerId));
  // The phone that started it already reported its activity.
  const starter = await device("production", {
    pushToStartToken: OTHER_PUSH_TOKEN,
    activities: [{ timerId, updateToken: UPDATE_TOKEN }],
  });
  await devices.syncClaimChange(uid, idle, active(timerId), NOW, deps);
  assert.deepEqual(waits, [devices.START_PUSH_DELAY_MS]);
  assert.equal(devices.START_PUSH_DELAY_MS, 6000);
  assert.equal(pushes.length, 1);
  const [push] = pushes;
  assert.equal(push.kind, "start");
  assert.equal(push.environment, "development");
  assert.equal(push.token, PUSH_TOKEN);
  assert.deepEqual(push.payload.aps.attributes, {
    timerId,
    bookId: "book",
    title: "Middlemarch",
    currentPage: 120,
    pageCount: 880,
    startedAtMs: Date.parse(START),
  });
  assert.equal(push.payload.aps.event, "start");
  assert.equal((await lockScreen.ref.get()).get("pushToStartToken"), PUSH_TOKEN);
  assert.ok((await starter.ref.get()).get("activities")[timerId]);
});

test("a timer stopped inside the wait sends nothing", async () => {
  const timerId = randomUUID();
  await device("production", { pushToStartToken: PUSH_TOKEN });
  await claim.set(active(timerId));
  duringWait = async () => {
    await claim.set({ version: 2, state: "idle", cleared: null });
  };
  await devices.syncClaimChange(uid, idle, active(timerId), NOW, deps);
  assert.deepEqual(pushes, []);
});

test("a stop sends an end push to each update token and clears the entry on every device", async () => {
  const timerId = randomUUID();
  await claim.set(active(timerId));
  const withToken = await device("production", {
    activities: [{ timerId, updateToken: UPDATE_TOKEN }],
  });
  const withoutToken = await device("development", {
    activities: [{ timerId, updateToken: null }],
  });
  const other = randomUUID();
  await withToken.ref.update({ [`activities.${other}`]: { updateToken: null, reportedAt: new Date() } });
  await claim.set(idle);
  const stoppedAtMs = NOW - 5000;
  await devices.syncClaimChange(uid, active(timerId), idle, stoppedAtMs, deps);
  assert.deepEqual(pushes, [{
    kind: "end",
    environment: "production",
    token: UPDATE_TOKEN,
    payload: {
      aps: {
        "timestamp": NOW / 1000,
        "event": "end",
        "content-state": { phase: "stopped", stoppedAtMs },
        "dismissal-date": NOW / 1000,
      },
    },
  }]);
  assert.deepEqual(Object.keys((await withToken.ref.get()).get("activities")), [other]);
  assert.deepEqual((await withoutToken.ref.get()).get("activities"), {});
  assert.deepEqual(waits, [], "an end is not delayed");
});

test("an activity reported before its timer's write reaches the server is stored, not ended", async () => {
  // The phone shows a timer it started at once, and can report it before
  // the claim write lands (always, when it started offline).
  const timerId = randomUUID();
  for (const before of [null, idle, cleared(randomUUID()), active(randomUUID())]) {
    if (before === null) await claim.delete(); else await claim.set(before);
    const phone = await device("production", {});
    assert.equal(await report({
      deviceId: phone.deviceId,
      secret: phone.secret,
      activities: [{ timerId, updateToken: UPDATE_TOKEN }],
    }), 204);
    assert.deepEqual(pushes, []);
    assert.equal((await phone.ref.get()).get("activities")[timerId].updateToken, UPDATE_TOKEN);
  }
});

test("a token reported for a timer the claim says is over gets an immediate end push and is not stored", async () => {
  const timerId = randomUUID();
  for (const over of [cleared(timerId), claimV2("book", { ...timer(timerId), state: "outcome-unknown", errorCode: "timeout" })]) {
    pushes = [];
    await claim.set(over);
    await endsLateReport(timerId);
  }
});

async function endsLateReport(timerId: string) {
  const phone = await device("production", {});
  assert.equal(await report({
    deviceId: phone.deviceId,
    secret: phone.secret,
    activities: [{ timerId, updateToken: UPDATE_TOKEN }],
  }), 204);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].kind, "end");
  assert.equal(pushes[0].token, UPDATE_TOKEN);
  assert.deepEqual((pushes[0].payload.aps["content-state"]), { phase: "stopped", stoppedAtMs: NOW });
  assert.deepEqual((await phone.ref.get()).get("activities"), {});
}

test("a reported activity for the shown timer is stored, and ended removes it", async () => {
  const timerId = randomUUID();
  await claim.set(active(timerId));
  const phone = await device("production", {});
  assert.equal(await report({
    deviceId: phone.deviceId,
    secret: phone.secret,
    activities: [{ timerId, updateToken: UPDATE_TOKEN }],
  }), 204);
  assert.equal((await phone.ref.get()).get("activities")[timerId].updateToken, UPDATE_TOKEN);
  assert.deepEqual(pushes, []);
  assert.equal(await report({ deviceId: phone.deviceId, secret: phone.secret, ended: [timerId] }), 204);
  assert.deepEqual((await phone.ref.get()).get("activities"), {});
});

test("APNs 410 or 400 BadDeviceToken removes the push-to-start token; other failures keep it", async () => {
  const gone = await device("production", { pushToStartToken: PUSH_TOKEN });
  const bad = await device("production", { pushToStartToken: OTHER_PUSH_TOKEN });
  const refusedToken = "12".repeat(80);
  const refused = await device("production", { pushToStartToken: refusedToken });
  answers.set(PUSH_TOKEN, { status: 410, reason: "Unregistered" });
  answers.set(OTHER_PUSH_TOKEN, { status: 400, reason: "BadDeviceToken" });
  answers.set(refusedToken, { status: 403, reason: "ExpiredProviderToken" });
  const timerId = randomUUID();
  await claim.set(active(timerId));
  await devices.syncClaimChange(uid, idle, active(timerId), NOW, deps);
  assert.equal(pushes.length, 3, "none of these answers is sent again");
  assert.deepEqual(waits, [devices.START_PUSH_DELAY_MS]);
  assert.equal((await gone.ref.get()).get("pushToStartToken"), null);
  assert.equal((await bad.ref.get()).get("pushToStartToken"), null);
  assert.equal((await refused.ref.get()).get("pushToStartToken"), refusedToken);
});

test("a push APNs refuses for now is sent again after a wait, twice at most", async () => {
  assert.deepEqual(devices.PUSH_RETRY_DELAYS_MS, [1000, 3000]);
  const phone = await device("production", { pushToStartToken: PUSH_TOKEN });
  const first = randomUUID();
  await claim.set(active(first));

  // Taken on the second try.
  answersInOrder.set(PUSH_TOKEN, [{ status: 503, reason: "ServiceUnavailable" }]);
  await devices.syncClaimChange(uid, idle, active(first), NOW, deps);
  assert.deepEqual(pushes.map((push) => push.kind), ["start", "start"]);
  assert.deepEqual(pushes[1], pushes[0], "the same push");
  assert.deepEqual(waits, [devices.START_PUSH_DELAY_MS, 1000]);

  // Refused every time: three sends, and the token stays.
  for (const status of [429, 500, 503]) {
    pushes = [];
    waits = [];
    answers.set(PUSH_TOKEN, { status, reason: null });
    await devices.syncClaimChange(uid, idle, active(first), NOW, deps);
    assert.equal(pushes.length, 3, `status ${status}`);
    assert.deepEqual(waits, [devices.START_PUSH_DELAY_MS, 1000, 3000]);
  }
  assert.equal((await phone.ref.get()).get("pushToStartToken"), PUSH_TOKEN);

  // An end push is sent again the same way, and its entry is cleared.
  answers = new Map();
  assert.equal(await report({
    deviceId: phone.deviceId, secret: phone.secret, activities: [{ timerId: first, updateToken: UPDATE_TOKEN }],
  }), 204);
  pushes = [];
  waits = [];
  answersInOrder.set(UPDATE_TOKEN, [{ status: 500, reason: "InternalServerError" }]);
  await claim.set(cleared(first));
  await devices.syncClaimChange(uid, active(first), cleared(first), NOW, deps);
  assert.deepEqual(pushes.map((push) => push.kind), ["end", "end"]);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual((await phone.ref.get()).get("activities"), {});
});

test("a wrong secret or an unknown device gets 401 and changes nothing", async () => {
  const timerId = randomUUID();
  await claim.set(active(timerId));
  const phone = await device("production", { pushToStartToken: PUSH_TOKEN });
  const before = (await phone.ref.get()).data();
  const wrong = `${phone.secret.slice(0, 42)}${phone.secret.endsWith("A") ? "B" : "A"}`;
  assert.equal(await report({
    deviceId: phone.deviceId,
    secret: wrong,
    pushToStartToken: OTHER_PUSH_TOKEN,
    activities: [{ timerId, updateToken: UPDATE_TOKEN }],
    unregister: true,
  }), 401);
  assert.equal(await report({ deviceId: randomUUID(), secret: phone.secret, unregister: true }), 401);
  assert.deepEqual((await phone.ref.get()).data(), before);
  assert.deepEqual(pushes, []);
});

test("unregister deletes the device", async () => {
  const phone = await device("production", { pushToStartToken: PUSH_TOKEN });
  assert.equal(await report({ deviceId: phone.deviceId, secret: phone.secret, unregister: true }), 204);
  assert.equal((await phone.ref.get()).exists, false);
  assert.equal(await report({ deviceId: phone.deviceId, secret: phone.secret }), 401);
});

test("the report endpoint answers 405, 400, 401 and 204 by status alone", async () => {
  const phone = await device("production", {});
  const call = async (method: string, body: unknown) => {
    let status = 0;
    let ended = false;
    const response = {
      status(code: number) { status = code; return response; },
      end() { ended = true; },
    };
    await functionsBundle.liveactivity.report({ method, body, headers: {}, get: () => undefined, header: () => undefined }, response);
    assert.ok(ended);
    return status;
  };
  const valid = { v: 1, uid, deviceId: phone.deviceId, secret: phone.secret, environment: "production" };
  assert.equal(await call("GET", undefined), 405);
  assert.equal(await call("POST", { ...valid, extra: true }), 400);
  assert.equal(await call("POST", "not json"), 400);
  assert.equal(await call("POST", { ...valid, secret: "B".repeat(43) }), 401);
  assert.equal(await call("POST", { ...valid, environment: "development" }), 204);
  assert.equal((await phone.ref.get()).get("environment"), "development");
});

test("a timer start skips the 6 s wait when the account has no registered iOS devices", async () => {
  const timerId = randomUUID();
  await claim.set(active(timerId));
  await devices.syncClaimChange(uid, idle, active(timerId), NOW, deps);
  assert.deepEqual(waits, []);
  assert.deepEqual(pushes, []);
});
