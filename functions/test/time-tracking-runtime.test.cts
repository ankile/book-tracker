require("./setup.cts");

// The timer request path against an in-memory Firestore double. Each
// transaction's reads are recorded per getAll call, and a plain tx.get
// fails the test: the Admin SDK sends a lazily started transaction's first
// read alone and queues the rest, so anything but one getAll costs an extra
// read round trip on the reader's tap.
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const test: typeof import("node:test").test = require("node:test");
const {randomUUID}: typeof import("node:crypto") = require("node:crypto");
// lib/index.js calls initializeApp, so it loads before any module that
// opens Firestore at import time.
const deployed: Deployed = require("../lib");
const {getFirestore}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");
const {
  claimV2,
  initialQueue,
}: typeof import("../src/shared/timeTracking") = require("../lib/shared/timeTracking");
const queueModule: typeof import("../src/timeTrackingQueue") = require("../lib/timeTrackingQueue");
const {togglFetch}: typeof import("../src/togglTransport") = require("../lib/togglTransport");

type TestContext = import("node:test").TestContext;
type Connection = import("../src/shared/timeTracking").Connection;
type TimerIntent = import("../src/shared/timeTracking").TimerIntent;
type TimerV2 = import("../src/shared/timeTracking").TimerV2;
type Data = Record<string, unknown>;
interface CallableFunction {
  run(data: unknown, context: unknown): Promise<unknown>;
  __endpoint: {availableMemoryMb?: number};
}
interface Deployed {
  timetracking: Record<string, CallableFunction> & {
    syncqueue: {run(event: unknown): Promise<void>};
  };
}

const db = getFirestore();
const secrets = getFirestore("secrets");
const uid = "owner";
const verified = {auth: {uid, token: {email_verified: true}}, app: {}};
const connection: Connection = {
  provider: "toggl",
  revision: "revision-a",
  accountId: "account",
  workspaceId: 3,
  projectId: 4,
};

interface FakeSnapshot {
  id: string;
  exists: boolean;
  data(): Data | undefined;
  get(field: string): unknown;
}
function snapshot(path: string, value: Data | undefined): FakeSnapshot {
  return {
    id: path.split("/").pop() ?? path,
    exists: value !== undefined,
    data: () => (value === undefined ? undefined : structuredClone(value)),
    get: (field: string) => value?.[field],
  };
}

// Paths map to plain objects. Every ref the code under test builds comes
// from the mocked db.doc / db.collection, so nothing reaches the network.
// `refs` replaces the plain ref for chosen paths (a listener, say).
function installStore(
  t: TestContext,
  docs: Record<string, Data | undefined>,
  refs: Record<string, object> = {},
) {
  const transactionReads: string[][] = [];
  const plainReads: string[] = [];
  const writes: string[] = [];
  let transactions = 0;
  const ref = (path: string) => ({
    path,
    id: path.split("/").pop() ?? path,
    get: async () => {
      plainReads.push(path);
      return snapshot(path, docs[path]);
    },
  });
  const collection = (path: string) => ({
    doc: (id: string) => ref(`${path}/${id}`),
    add: async (value: Data) => {
      docs[`${path}/${randomUUID()}`] = value;
    },
  });
  t.mock.method(db, "doc", (path: string) => refs[path] ?? ref(path));
  t.mock.method(db, "collection", collection);
  t.mock.method(secrets, "doc", (path: string) => ref(`secrets:${path}`));
  t.mock.method(db, "runTransaction", async (handler: (tx: unknown) => Promise<unknown>) => {
    transactions += 1;
    const staged: Array<() => void> = [];
    const result = await handler({
      getAll: async (...refs: Array<{path: string}>) => {
        transactionReads.push(refs.map((r) => r.path));
        return refs.map((r) => snapshot(r.path, docs[r.path]));
      },
      get: async () => {
        throw new Error("Use one tx.getAll per transaction.");
      },
      create: (r: {path: string}, value: Data) => {
        assert.equal(docs[r.path], undefined, `${r.path} already exists`);
        staged.push(() => (docs[r.path] = structuredClone(value)));
      },
      set: (r: {path: string}, value: Data) => {
        staged.push(() => (docs[r.path] = structuredClone(value)));
      },
      update: (r: {path: string}, patch: Data) => {
        staged.push(() => (docs[r.path] = {...docs[r.path], ...structuredClone(patch)}));
      },
    });
    for (const write of staged) write();
    writes.push(...staged.map(() => "write"));
    return result;
  });
  return {
    docs,
    transactionReads,
    plainReads,
    get transactions() {
      return transactions;
    },
  };
}

function intent(action: "start" | "stop", remote: TimerIntent["remote"] = null): TimerIntent {
  return {
    version: 2,
    operationId: randomUUID(),
    timerId: randomUUID(),
    bookId: "book",
    connection,
    action,
    start: "2026-12-01T10:00:00.000Z",
    end: action === "stop" ? new Date(Date.now() - 1000).toISOString() : null,
    description: "The Book",
    remote,
  };
}

function baseDocs(): Record<string, Data | undefined> {
  return {
    [`users/${uid}`]: {uid, timeTracking: connection},
    "configuration/timeTracking": {threeggleEnabled: true, timerWriteVersion: 2},
    [`secrets:timeTrackingTokens/${uid}/revisions/revision-a`]: {apiToken: "toggl-token"},
  };
}

// A running remote Toggl timer, and the stop intent that targets it.
function runningTimer(): {docs: Record<string, Data | undefined>; stop: TimerIntent} {
  const start = intent("start");
  const timer: TimerV2 = {
    version: 2,
    timerId: start.timerId,
    operationId: start.operationId,
    connection,
    state: "remote",
    start: start.start,
    claimedAt: Date.now() - 600000,
    remote: {provider: "toggl", entryId: 77},
    queueId: null,
    errorCode: null,
  };
  const stop: TimerIntent = {...intent("stop", timer.remote), timerId: timer.timerId, start: timer.start};
  return {
    docs: {
      ...baseDocs(),
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: timer},
      [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
    },
    stop,
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});
}

test("accept reads its five documents in one getAll and never a quota counter", async (t) => {
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
    [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
  });
  const start = intent("start");
  const claimed = await queueModule.acceptTimerIntent(uid, start, null);
  assert.ok(claimed);
  assert.equal(claimed.status, "processing");
  assert.deepEqual(store.transactionReads, [[
    `users/${uid}/timerOperations/${start.operationId}`,
    `users/${uid}/books/book`,
    `users/${uid}/timerLifecycle/current`,
    "configuration/timeTracking",
    `users/${uid}`,
  ]]);
  assert.deepEqual(
    Object.keys(store.docs).filter((path) => path.includes("functionQuotas")),
    [],
  );
});

test("a queued stop claims, persists and records with one getAll each, recording without a user read", async (t) => {
  const {docs, stop} = runningTimer();
  const stopping: TimerV2 = {
    ...(docs[`users/${uid}/books/book`]?.activeTimer as TimerV2),
    state: "stopping",
    operationId: stop.operationId,
    queueId: stop.operationId,
  };
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {
    ...docs,
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: stopping},
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", stopping),
    [queuePath]: {...initialQueue(stop, Date.now()), rowCounted: true},
  });
  const requests: string[] = [];
  t.mock.method(global, "fetch", async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${new URL(url).pathname}`);
    if (init.method === "GET") return json({id: 77, start: stop.start, duration: -1});
    return json({id: 77, start: stop.start, duration: 600});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.deepEqual(requests, [
    "GET /api/v9/me/time_entries/77",
    "PUT /api/v9/workspaces/3/time_entries/77",
  ]);
  assert.deepEqual(store.transactionReads, [
    [queuePath, `users/${uid}`],
    [queuePath, `users/${uid}`],
    [queuePath, `users/${uid}/books/book`, `users/${uid}/timerLifecycle/current`],
  ]);
  assert.equal(store.docs[queuePath]?.status, "synced");
  assert.equal(store.docs[`users/${uid}/books/book`]?.activeTimer, null);
  assert.deepEqual(
    Object.keys(store.docs).filter((path) => path.includes("functionQuotas")),
    [],
  );
});

test("an inline Toggl 429 becomes a queued retry at once instead of sleeping in the tap", {timeout: 5000}, async (t) => {
  const {docs, stop} = runningTimer();
  const store = installStore(t, docs);
  const claimed = await queueModule.acceptTimerIntent(uid, stop, null);
  assert.ok(claimed);
  assert.equal(claimed.prepared?.provider === "toggl" && claimed.prepared.action, "stop_now");
  const fetches = t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await queueModule.processTimerQueue(uid, stop.operationId, {item: claimed, token: "toggl-token"});
  assert.equal(fetches.mock.callCount(), 1);
  const row = store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`];
  assert.equal(row?.status, "pending");
  assert.equal(row?.errorCode, "rate_limited");
  assert.equal(typeof row?.retryAt, "number");
});

test("the queue path still waits out one Toggl 429 and retries", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let calls = 0;
  t.mock.method(global, "fetch", async () => {
    calls += 1;
    return new Response("", {status: calls === 1 ? 429 : 200});
  });
  const reply = togglFetch("token", "GET", "/me");
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  assert.equal(calls, 1);
  t.mock.timers.tick(30000);
  assert.equal((await reply).status, 200);
  assert.equal(calls, 2);
});

test("warm-up also opens the secrets database channel with the caller's credential parent", async (t) => {
  const store = installStore(t, baseDocs());
  for (const name of ["accept", "context"]) {
    store.plainReads.length = 0;
    assert.deepEqual(await deployed.timetracking[name].run({warmup: true}, verified), {warm: true});
    assert.deepEqual(store.plainReads.sort(), [`secrets:timeTrackingTokens/${uid}`, `users/${uid}`]);
  }
  assert.equal(store.transactions, 0);
});

test("sweep starts the live-user read and the queue query together and runs no quota transaction", {timeout: 5000}, async (t) => {
  const store = installStore(t, baseDocs());
  let releaseUser = (): void => undefined;
  let queried = false;
  t.mock.method(db, "collection", (path: string) => {
    if (path === "users") {
      return {doc: (id: string) => ({get: () => new Promise((resolve) => {
        releaseUser = () => resolve(snapshot(`users/${id}`, store.docs[`users/${id}`]));
      })})};
    }
    assert.equal(path, `users/${uid}/timeTrackingQueue`);
    const query = {
      where: () => query,
      limit: () => query,
      get: async () => {
        queried = true;
        return {docs: []};
      },
    };
    return query;
  });
  const swept = deployed.timetracking.sweep.run({}, verified);
  for (let turn = 0; turn < 100 && !queried; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(queried, "the queue query waited for the live-user read");
  releaseUser();
  assert.deepEqual(await swept, {processed: 0});
  assert.equal(store.transactions, 0);
});

test("the start context reads the user and credential and asks Threeggle, with no quota transaction", async (t) => {
  const threeggle: Connection = {provider: "threeggle", revision: "revision-t", serviceId: "service", accountId: "account", projectId: "reading"};
  const store = installStore(t, {
    [`users/${uid}`]: {uid, timeTracking: threeggle},
    [`secrets:timeTrackingTokens/${uid}/revisions/revision-t`]: {apiToken: "threeggle-token"},
  });
  const saved = process.env.THREEGGLE_API_URL;
  process.env.THREEGGLE_API_URL = "https://threeggle.example/api/time-tracking/v1";
  t.after(() => {
    if (saved === undefined) delete process.env.THREEGGLE_API_URL;
    else process.env.THREEGGLE_API_URL = saved;
  });
  t.mock.method(global, "fetch", async () => json({
    apiVersion: 1,
    ok: true,
    result: {
      serviceId: "service",
      accountId: "account",
      actions: ["context", "projects", "entry", "operation", "start", "stop", "create_interval"],
      serverTime: Date.now(),
      current: null,
      readiness: "ready",
      limits: {maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256},
    },
  }));
  const inspected = await deployed.timetracking.context.run({includeProjects: false}, verified) as {projects: unknown[]};
  assert.deepEqual(inspected.projects, []);
  assert.equal(store.transactions, 0);
  assert.deepEqual(store.plainReads, [`users/${uid}`, `secrets:timeTrackingTokens/${uid}/revisions/revision-t`]);
});

test("every time-tracking callable runs on the 1 GB (1.4 GHz) tier", () => {
  for (const [name, fn] of Object.entries(deployed.timetracking)) {
    if (name === "syncqueue") continue;
    assert.equal((fn as CallableFunction).__endpoint.availableMemoryMb, 1024, name);
  }
});

// The queue trigger sees the row its callable claimed when creating it.
// Instead of failing (and being redelivered ~12 s later) it watches the
// row until that worker releases it.
function leasedRow(t: TestContext, claimedAt: number) {
  const start = intent("start");
  const row = {
    ...initialQueue(start, Date.now()),
    status: "processing",
    attempts: 1,
    claimedAt,
    rowCounted: true,
    prepared: {provider: "toggl", action: "start", start: start.start, end: null, description: start.description, entryId: null},
  };
  const path = `users/${uid}/timeTrackingQueue/${start.operationId}`;
  const docs: Record<string, Data | undefined> = {...baseDocs(), [path]: row};
  let emit: (value: Data | undefined) => void = () => undefined;
  let unsubscribed = false;
  const queueRef = {
    path,
    get: async () => snapshot(path, docs[path]),
    onSnapshot: (next: (snap: FakeSnapshot) => void) => {
      emit = (value) => next(snapshot(path, value));
      queueMicrotask(() => emit(docs[path]));
      return () => {
        unsubscribed = true;
      };
    },
  };
  const store = installStore(t, docs, {[path]: queueRef});
  return {
    store,
    path,
    event: {params: {uid, operationId: start.operationId}, data: {after: snapshot(path, row)}},
    finish(value: Data) {
      store.docs[path] = value;
      emit(value);
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

test("the queue trigger waits for an inline callable's lease and acknowledges its finished row", {timeout: 5000}, async (t) => {
  const leased = leasedRow(t, Date.now());
  const delivered = deployed.timetracking.syncqueue.run(leased.event);
  await new Promise((resolve) => setImmediate(resolve));
  leased.finish({...leased.store.docs[leased.path], status: "synced"});
  await delivered;
  assert.equal(leased.store.transactions, 0);
  assert.ok(leased.unsubscribed);
});

test("the queue trigger takes over a row whose worker died once its lease runs out", {timeout: 5000}, async (t) => {
  // A lease with 50 ms left: the trigger waits it out (plus its 1 s margin)
  // and then reclaims the expired row and delivers it itself.
  const leased = leasedRow(t, Date.now() - 180000 + 50);
  const fetches = t.mock.method(global, "fetch", async () => json({id: 88, start: new Date().toISOString()}));
  await deployed.timetracking.syncqueue.run(leased.event);
  assert.equal(fetches.mock.callCount(), 1);
  assert.equal(leased.store.docs[leased.path]?.attempts, 2);
  assert.equal(leased.store.docs[leased.path]?.status, "synced");
  assert.ok(leased.unsubscribed);
});

// A stale prefetched context makes running_changed an expected answer to a
// start: the client re-prompts. Every other terminal, paused or
// outcome-unknown result is still reported as an issue.
test("a start refused with running_changed is not reported as an operation failure", () => {
  const {reportsFailure} = queueModule;
  assert.equal(reportsFailure("start", {status: "terminal", code: "running_changed"}), false);
  assert.equal(reportsFailure("start", {status: "terminal", code: "project_not_found"}), true);
  assert.equal(reportsFailure("stop", {status: "terminal", code: "running_changed"}), true);
  assert.equal(reportsFailure("start", {status: "paused", code: "unauthorized"}), true);
  assert.equal(reportsFailure("stop", {status: "outcome-unknown", code: null}), true);
  assert.equal(reportsFailure("start", {status: "synced", code: null}), false);
});
