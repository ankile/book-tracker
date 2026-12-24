require("./setup.cts");

// The timer request path against an in-memory Firestore double. Each
// transaction's reads are recorded per getAll call, and a plain tx.get
// fails the test: the Admin SDK sends a lazily started transaction's first
// read alone and queues the rest, so anything but one getAll costs an extra
// read round trip on the reader's tap.
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const test: typeof import("node:test").test = require("node:test");
const {randomUUID}: typeof import("node:crypto") = require("node:crypto");
// lib/functions/src/index.js calls initializeApp, so it loads before any module that
// opens Firestore at import time.
const deployed: Deployed = require("../lib/functions/src");
const {FieldValue, getFirestore, Timestamp}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");
const {logger}: typeof import("firebase-functions") = require("firebase-functions");
const {
  claimV2,
  initialQueue,
  operationAck,
}: typeof import("../../shared/timeTracking.ts") = require("../lib/shared/timeTracking");
// The released client's (66e0232) readers, with its own decoders: every
// document the code under test writes must still pass them.
const {readAsReleased}: typeof import("../../tests/released-66e0232/readers.ts") =
  require("../../tests/released-66e0232/readers.ts");
const queueModule: typeof import("../src/timeTrackingQueue") = require("../lib/functions/src/timeTrackingQueue");
const {togglFetch}: typeof import("../src/togglTransport") = require("../lib/functions/src/togglTransport");

type TestContext = import("node:test").TestContext;
type Connection = import("../../shared/timeTracking.ts").Connection;
type TimerIntent = import("../../shared/timeTracking.ts").TimerIntent;
type TimerV2 = import("../../shared/timeTracking.ts").TimerV2;
type Data = Record<string, unknown>;
interface CallableFunction {
  run(data: unknown, context: unknown): Promise<unknown>;
  __endpoint: {availableMemoryMb?: number};
}
interface Deployed {
  timetracking: Record<string, CallableFunction> & {
    syncqueue: {
      run(event: unknown): Promise<void>;
      __endpoint: {
        timeoutSeconds?: number;
        concurrency?: number;
        eventTrigger: {retry?: boolean; eventFilterPathPatterns: Record<string, string>};
      };
    };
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
  const written = new Set<string>();
  let transactions = 0;
  // After the test: a released device reads every written document.
  t.after(() => {
    for (const path of written) {
      const value = docs[path];
      if (value !== undefined) readAsReleased(path, value);
    }
  });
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
      const added = `${path}/${randomUUID()}`;
      docs[added] = value;
      written.add(added);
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
        written.add(r.path);
        staged.push(() => (docs[r.path] = structuredClone(value)));
      },
      set: (r: {path: string}, value: Data, options?: {merge?: boolean}) => {
        written.add(r.path);
        staged.push(() => (docs[r.path] = options?.merge ? {...docs[r.path], ...structuredClone(value)} : structuredClone(value)));
      },
      update: (r: {path: string}, patch: Data) => {
        written.add(r.path);
        staged.push(() => (docs[r.path] = {...docs[r.path], ...structuredClone(patch)}));
      },
    });
    for (const write of staged) write();
    writes.push(...staged.map(() => "write"));
    return result;
  });
  return {
    docs,
    written,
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
    "configuration/timeTracking": {threeggleEnabled: true},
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

// Every queued operation has its acknowledgement (the rules and the accept
// transaction create both); a stop's clocks are on it.
function ackDoc(op: TimerIntent, clock: {clockOffset?: number; startClockOffset?: number} = {}): Record<string, Data> {
  return {[`users/${uid}/timerOperations/${op.operationId}`]: {...operationAck(op, Date.now()), intent: op, ...clock}};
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
  const claimed = await queueModule.acceptTimerIntent(uid, start, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  assert.equal(claimed.item.status, "processing");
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

test("accept on stop omits configuration/timeTracking and reads four documents in one getAll", async (t) => {
  const {docs, stop} = runningTimer();
  const store = installStore(t, docs);
  const claimed = await queueModule.acceptTimerIntent(uid, stop, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  assert.equal(claimed.item.status, "processing");
  assert.deepEqual(store.transactionReads, [[
    `users/${uid}/timerOperations/${stop.operationId}`,
    `users/${uid}/books/book`,
    `users/${uid}/timerLifecycle/current`,
    `users/${uid}`,
  ]]);
});

test("a Toggl start is accepted with the controls absent or holding the retired v1 writer switch", async (t) => {
  for (const controls of [undefined, {threeggleEnabled: false, timerWriteVersion: 1}]) {
    installStore(t, {
      ...baseDocs(),
      "configuration/timeTracking": controls,
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
      [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
    });
    const claimed = await queueModule.acceptTimerIntent(uid, intent("start"), null, queueModule.NO_REQUEST_CLOCK);
    assert.equal(claimed?.item.status, "processing", JSON.stringify(controls));
    t.mock.restoreAll();
  }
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
    ...ackDoc(stop),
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
    [queuePath, `users/${uid}`, `users/${uid}/timerOperations/${stop.operationId}`],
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
  const claimed = await queueModule.acceptTimerIntent(uid, stop, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  assert.equal(claimed.item.prepared?.provider === "toggl" && claimed.item.prepared.action, "stop_now");
  const fetches = t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await queueModule.processTimerQueue(uid, stop.operationId, {...claimed, token: "toggl-token"});
  assert.equal(fetches.mock.callCount(), 1);
  const row = store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`];
  assert.equal(row?.status, "pending");
  assert.equal(row?.errorCode, "rate_limited");
  assert.equal(typeof row?.retryAt, "number");
});

// The inline stop_now stops at Toggl's clock on arrival, which is the tap.
// Its redelivery arrives a minute or more later, so it must stop at the
// recorded tap time instead, and record the interval ending there.
test("a redelivered stop_now stops at the tap time, not at Toggl's clock", {timeout: 5000}, async (t) => {
  const running = runningTimer();
  const docs = running.docs;
  // Toggl keeps whole seconds; a tap 5 s ago on a second boundary.
  const stop: TimerIntent = {
    ...running.stop,
    end: new Date(Math.floor((Date.now() - 5000) / 1000) * 1000).toISOString(),
  };
  const store = installStore(t, docs);
  const claimed = await queueModule.acceptTimerIntent(uid, stop, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  const limited = t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await queueModule.processTimerQueue(uid, stop.operationId, {...claimed, token: "toggl-token"});
  limited.mock.restore();
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  assert.equal(store.docs[queuePath]?.status, "pending");
  // The retry window has passed.
  store.docs[queuePath] = {...store.docs[queuePath], retryAt: Date.now() - 1};
  const requests: Array<{method: string; path: string; body: unknown}> = [];
  t.mock.method(global, "fetch", async (url: string, init: RequestInit) => {
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({method: String(init.method), path: new URL(url).pathname, body});
    if (init.method === "GET") return json({id: 77, start: stop.start, duration: -1});
    const end = Date.parse((body as {stop: string}).stop);
    return json({id: 77, start: stop.start, duration: (end - Date.parse(stop.start)) / 1000});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.deepEqual(requests, [
    {method: "GET", path: "/api/v9/me/time_entries/77", body: undefined},
    {method: "PUT", path: "/api/v9/workspaces/3/time_entries/77", body: {stop: stop.end}},
  ]);
  assert.equal(store.docs[queuePath]?.status, "synced");
  assert.deepEqual(store.docs[`users/${uid}/timeTrackingResults/${stop.operationId}`]?.interval, {
    start: stop.start,
    end: stop.end,
  });
  assert.equal(store.docs[`users/${uid}/books/book`]?.activeTimer, null);
});

test("a redelivered stop_now from a client clock running ahead never stops in the future", async (t) => {
  const running = runningTimer();
  const stop: TimerIntent = {...running.stop, end: new Date(Date.now() + 600000).toISOString()};
  const store = installStore(t, running.docs);
  assert.ok(await queueModule.acceptTimerIntent(uid, stop, null, queueModule.NO_REQUEST_CLOCK));
  // Its inline delivery was lost: the row waits for a redelivery.
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  store.docs[queuePath] = {...store.docs[queuePath], status: "pending", claimedAt: Date.now() - 600000};
  let sent = "";
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return json({id: 77, start: stop.start, duration: -1});
    sent = (JSON.parse(String(init.body)) as {stop: string}).stop;
    return json({id: 77, start: stop.start, duration: Math.floor((Date.parse(sent) - Date.parse(stop.start)) / 1000)});
  });
  const before = Date.now();
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.ok(Date.parse(sent) >= before && Date.parse(sent) <= Date.now(), sent);
  assert.equal(store.docs[queuePath]?.status, "synced");
});

test("a redelivered stop_now keeps an entry Toggl already completed", async (t) => {
  const running = runningTimer();
  const stop: TimerIntent = {...running.stop, end: new Date(Math.floor((Date.now() - 60000) / 1000) * 1000).toISOString()};
  const store = installStore(t, running.docs);
  assert.ok(await queueModule.acceptTimerIntent(uid, stop, null, queueModule.NO_REQUEST_CLOCK));
  // The inline PATCH stopped the entry but its answer was lost.
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  store.docs[queuePath] = {...store.docs[queuePath], status: "pending", claimedAt: Date.now() - 600000};
  const stoppedAt = Date.parse(stop.end as string) + 30000;
  const methods: string[] = [];
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(String(init.method));
    return json({id: 77, start: stop.start, duration: (stoppedAt - Date.parse(stop.start)) / 1000});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.deepEqual(methods, ["GET"], "a completed entry is never stopped again");
  assert.equal(store.docs[queuePath]?.status, "synced");
  assert.deepEqual(store.docs[`users/${uid}/timeTrackingResults/${stop.operationId}`]?.interval, {
    start: stop.start,
    end: new Date(stoppedAt).toISOString(),
  });
});

test("an inline Toggl 429 on a start also becomes a queued retry and leaves the timer starting", {timeout: 5000}, async (t) => {
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
    [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
  });
  const start = intent("start");
  const claimed = await queueModule.acceptTimerIntent(uid, start, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  const fetches = t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await queueModule.processTimerQueue(uid, start.operationId, {...claimed, token: "toggl-token"});
  assert.equal(fetches.mock.callCount(), 1);
  const row = store.docs[`users/${uid}/timeTrackingQueue/${start.operationId}`];
  assert.equal(row?.status, "pending");
  assert.equal(row?.errorCode, "rate_limited");
  assert.equal(typeof row?.retryAt, "number");
  const timer = store.docs[`users/${uid}/books/book`]?.activeTimer as TimerV2;
  assert.equal(timer.state, "starting");
  assert.equal(timer.errorCode, "rate_limited");
});

// A connection replaced after acceptance must not receive the old row:
// the claim refuses it before taking a lease, and the persist step before
// the request crosses the remote boundary.
const replaced: Connection = {...connection, revision: "revision-b"};

test("the queue claim refuses a row whose connection changed, leaving it unclaimed", async (t) => {
  const {docs, stop} = runningTimer();
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const row = {...initialQueue(stop, Date.now()), rowCounted: true};
  const store = installStore(t, {...docs, [`users/${uid}`]: {uid, timeTracking: replaced}, [queuePath]: row});
  const fetches = t.mock.method(global, "fetch", async () => json({}));
  await assert.rejects(queueModule.processTimerQueue(uid, stop.operationId), {code: "failed-precondition"});
  assert.deepEqual(store.docs[queuePath], row);
  assert.equal(fetches.mock.callCount(), 0);
});

test("the persist step refuses a claimed row whose connection changed before its request", async (t) => {
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
    [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
  });
  const start = intent("start");
  const claimed = await queueModule.acceptTimerIntent(uid, start, null, queueModule.NO_REQUEST_CLOCK);
  assert.ok(claimed);
  // An inline Toggl start is ambiguous, so it still runs the persist step.
  store.docs[`users/${uid}`] = {uid, timeTracking: replaced};
  const fetches = t.mock.method(global, "fetch", async () => json({id: 88, start: start.start}));
  await assert.rejects(
    queueModule.processTimerQueue(uid, start.operationId, {...claimed, token: "toggl-token"}),
    {code: "failed-precondition"},
  );
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal(store.docs[`users/${uid}/timeTrackingQueue/${start.operationId}`]?.status, "processing");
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
    const answer = await deployed.timetracking[name].run({warmup: true}, verified) as Data;
    assert.equal(answer.warm, true);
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

// The trigger may outlive its own 180 s lease only because reclaimable
// requests are idempotent and recording is fenced (see timeTracking.ts);
// a change to either setting must revisit that argument.
test("the queue trigger keeps its 540 s timeout and Eventarc retry", () => {
  const endpoint = deployed.timetracking.syncqueue.__endpoint;
  assert.equal(endpoint.timeoutSeconds, 540);
  assert.equal(endpoint.eventTrigger.retry, true);
  assert.equal(endpoint.concurrency, 1);
  assert.equal(
    endpoint.eventTrigger.eventFilterPathPatterns.document,
    "users/{uid}/timeTrackingQueue/{operationId}",
  );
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
  const docs: Record<string, Data | undefined> = {...baseDocs(), [path]: row, ...ackDoc(start)};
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

// A listener the test drives by hand, under mocked timers and clock.
function manualListener(t: TestContext) {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: Date.parse("2026-12-10T12:00:00.000Z")});
  const path = `users/${uid}/timeTrackingQueue/leased`;
  let emit: (value: Data) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const listener = {
    path,
    reads: 0,
    unsubscribed: false,
    get: async () => {
      listener.reads += 1;
      return snapshot(path, {status: "pending"});
    },
    onSnapshot: (next: (snap: FakeSnapshot) => void, error: (error: Error) => void) => {
      emit = (value) => next(snapshot(path, value));
      fail = error;
      return () => {
        listener.unsubscribed = true;
      };
    },
    emit: (value: Data) => emit(value),
    fail: (error: Error) => fail(error),
  };
  t.mock.method(db, "doc", () => listener);
  return listener;
}
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  return done;
}

test("a lease wait whose listen stream never delivers still ends with the lease", async (t) => {
  const listener = manualListener(t);
  const released = queueModule.leaseReleased(db.doc(listener.path), Date.now() - 180000 + 1000);
  t.mock.timers.tick(1999);
  assert.equal(await settled(released), false);
  t.mock.timers.tick(1);
  assert.equal(await settled(released), true);
  assert.equal((await released).get("status"), "pending");
  assert.equal(listener.reads, 1);
  assert.ok(listener.unsubscribed);
});

test("a re-claim seen while waiting moves the lease expiry to the new claim", async (t) => {
  const listener = manualListener(t);
  const released = queueModule.leaseReleased(db.doc(listener.path), Date.now() - 180000 + 1000);
  // Another worker re-claims the row just before the first lease ends.
  listener.emit({status: "processing", claimedAt: Date.now()});
  t.mock.timers.tick(5000);
  assert.equal(await settled(released), false, "released on the replaced lease");
  t.mock.timers.tick(176000);
  assert.equal(await settled(released), true);
  assert.equal((await released).get("status"), "processing");
  assert.equal(listener.reads, 0);
  assert.ok(listener.unsubscribed);
});

test("a lease wait whose listener fails rejects and leaves no expiry behind", async (t) => {
  const listener = manualListener(t);
  const released = queueModule.leaseReleased(db.doc(listener.path), Date.now() - 180000 + 1000);
  listener.fail(new Error("listen stream failed"));
  await assert.rejects(released, /listen stream failed/);
  t.mock.timers.tick(5000);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  assert.equal(listener.reads, 0, "the cleared expiry never reads the row");
});

// syncqueue waits on the lease the row records, not on one it starts itself:
// a wait timed from the trigger would hold an instance for a full lease
// after a claim that is about to expire.
test("syncqueue times its lease wait from the row's claimedAt", () => {
  const {readFileSync}: typeof import("node:fs") = require("node:fs");
  const source = readFileSync(`${__dirname}/../src/timeTrackingSyncQueue.ts`, "utf8");
  assert.match(source, /const claimedAt: unknown = event\.data\.after\.get\("claimedAt"\);/);
  assert.match(source, /await leaseReleased\(ref, claimedAt\);/);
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

// --- Device clock skew ------------------------------------------------------
// A device whose clock runs two hours behind the server's. Each delivery
// that sends its device time (sentAt) is measured; the times the server
// sends to a provider are the device's taps moved onto the server's clock.
const BEHIND = 2 * 3_600_000;
const threeggleConnection: Connection = {
  provider: "threeggle", revision: "revision-t", serviceId: "service", accountId: "account", projectId: "reading",
};
function useThreeggle(t: TestContext) {
  const saved = process.env.THREEGGLE_API_URL;
  process.env.THREEGGLE_API_URL = "https://threeggle.example/api/time-tracking/v1";
  t.after(() => {
    if (saved === undefined) delete process.env.THREEGGLE_API_URL;
    else process.env.THREEGGLE_API_URL = saved;
  });
}
const unavailable = () => json({apiVersion: 1, ok: false, error: {code: "index_not_ready", message: "Try later."}}, 503);

const ackPath = (op: TimerIntent) => `users/${uid}/timerOperations/${op.operationId}`;
const RELEASED_ROW_KEYS = ["attempts", "claimedAt", "createdAt", "errorCode", "intent", "prepared", "resolution", "retryAt", "rowCounted", "status", "successorId", "version"];
const install = "99999999-9999-4999-8999-999999999999";

test("a redelivered stop_now from a device clock running behind stops at the tap on the server's clock", {timeout: 5000}, async (t) => {
  const running = runningTimer();
  // The remote entry started 30 minutes ago by the server's (and Toggl's) clock.
  const remoteStart = new Date(Math.floor((Date.now() - 1_800_000) / 1000) * 1000).toISOString();
  const timer = {...(running.docs[`users/${uid}/books/book`]?.activeTimer as TimerV2), start: remoteStart};
  const docs = {
    ...running.docs,
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: timer},
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
  };
  // The tap, 5 s ago, by a clock two hours behind: before the entry began.
  const tapped = Date.now() - 5000;
  const stop: TimerIntent = {...running.stop, start: remoteStart, end: new Date(tapped - BEHIND).toISOString()};
  const store = installStore(t, docs);
  const limited = t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  const before = Date.now();
  const answer = await deployed.timetracking.accept.run(
    {intent: stop, expectedRunning: null, sentAt: Date.now() - BEHIND, installId: install},
    verified,
  ) as {clock: {receivedAt: number; repliedAt: number}};
  limited.mock.restore();
  assert.ok(answer.clock.receivedAt >= before && answer.clock.repliedAt >= answer.clock.receivedAt && answer.clock.repliedAt <= Date.now());
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const row = store.docs[queuePath] as Data & {intent: TimerIntent; prepared: {end: string}};
  assert.equal(row.status, "pending");
  assert.deepEqual(Object.keys(row).sort(), RELEASED_ROW_KEYS, "no clock on the row");
  const ack = store.docs[ackPath(stop)] as Data & {clockOffset: number};
  assert.ok(ack.clockOffset >= BEHIND && ack.clockOffset < BEHIND + 1000, String(ack.clockOffset));
  assert.deepEqual(row.intent, stop, "the intent keeps the device's own times");
  assert.deepEqual(ack.intent, stop);
  assert.equal(row.prepared.end, new Date(Date.parse(stop.end as string) + ack.clockOffset).toISOString());
  store.docs[queuePath] = {...row, retryAt: Date.now() - 1};
  let sent = "";
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return json({id: 77, start: remoteStart, duration: -1});
    sent = (JSON.parse(String(init.body)) as {stop: string}).stop;
    return json({id: 77, start: remoteStart, duration: Math.floor((Date.parse(sent) - Date.parse(remoteStart)) / 1000)});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.equal(store.docs[queuePath]?.status, "synced", String(store.docs[queuePath]?.errorCode));
  assert.ok(Date.parse(sent) >= tapped && Date.parse(sent) < tapped + 1000, `${sent} vs ${new Date(tapped).toISOString()}`);
  assert.deepEqual(Object.keys(store.docs[queuePath] as Data).sort(), RELEASED_ROW_KEYS, "the claim rewrite adds none");
});

test("an accept without sentAt keeps today's behavior and stores no offset", async (t) => {
  const {docs, stop} = runningTimer();
  const store = installStore(t, docs);
  t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  const answer = await deployed.timetracking.accept.run({intent: stop, expectedRunning: null}, verified) as Data;
  assert.equal(answer.accepted, true);
  assert.equal(answer.operationId, stop.operationId);
  const row = store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`] as Data & {prepared: {end: string}};
  assert.deepEqual(Object.keys(row).sort(), RELEASED_ROW_KEYS);
  assert.equal(Object.hasOwn(store.docs[ackPath(stop)] as Data, "clockOffset"), false);
  assert.equal(row.prepared.end, stop.end);
});

test("an offset within the tolerance leaves the device's times as they are", async (t) => {
  const {docs, stop} = runningTimer();
  const store = installStore(t, docs);
  t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await deployed.timetracking.accept.run({intent: stop, expectedRunning: null, sentAt: Date.now() - 10_000}, verified);
  const row = store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`] as Data & {prepared: {end: string}};
  assert.ok(((store.docs[ackPath(stop)] as Data).clockOffset as number) >= 10_000);
  assert.equal(row.prepared.end, stop.end);
});

test("accept refuses a malformed clock, and its warm-up answers with the server's clock", async (t) => {
  const {docs, stop} = runningTimer();
  installStore(t, docs);
  const now = Date.now();
  for (const clock of [
    ...["1700000000000", 1.5, 0, -1, null, Number.MAX_SAFE_INTEGER + 2].map((sentAt) => ({sentAt})),
    ...["5", 1.5, null, Number.MAX_SAFE_INTEGER + 2].map((clockOffset) => ({sentAt: now, clockOffset})),
    {clockOffset: 5},
    {sentAt: now, installId: "device"},
    {sentAt: now, installId: 5},
  ])
    await assert.rejects(
      deployed.timetracking.accept.run({intent: stop, expectedRunning: null, ...clock}, verified),
      {code: "invalid-argument"},
      JSON.stringify(clock),
    );
  const before = Date.now();
  const warm = await deployed.timetracking.accept.run({warmup: true, sentAt: Date.now() - BEHIND, installId: install}, verified) as {warm: true; clock: {receivedAt: number; repliedAt: number}};
  assert.equal(warm.warm, true);
  assert.ok(warm.clock.receivedAt >= before && warm.clock.repliedAt >= warm.clock.receivedAt && warm.clock.repliedAt <= Date.now());
});

// receivedAt − sentAt is the skew plus the call's latency. A device whose
// clock is right, on a call that took 20 s, must not have its tap moved 20 s.
test("a slow call's latency is not read as skew: the client's round-trip estimate is used, within the call's bound", async (t) => {
  for (const [behind, latency, estimate, expected] of [
    // Right clock, 20 s call, round trips say 0: the tap stays.
    [0, 20_000, 0, 0],
    // Two hours behind, 20 s call: two hours, not two hours and 20 s.
    [BEHIND, 20_000, BEHIND, BEHIND],
    // An estimate further behind than the call allows is held to the bound.
    [0, 30_000, BEHIND, 30_000],
    // No estimate: the bound, as the best evidence there is.
    [BEHIND, 0, undefined, BEHIND],
  ] as const) {
    const {docs, stop} = runningTimer();
    const store = installStore(t, docs);
    t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
    await deployed.timetracking.accept.run({
      intent: stop, expectedRunning: null, sentAt: Date.now() - behind - latency, installId: install,
      ...(estimate === undefined ? {} : {clockOffset: estimate}),
    }, verified);
    const used = (store.docs[ackPath(stop)] as Data).clockOffset as number;
    assert.ok(used >= expected && used < expected + 1000, `${behind}/${latency}/${estimate}: ${used}`);
    t.mock.reset();
  }
});

test("an online Threeggle stop sent on a slow call still ends at the tap, not at its arrival", {timeout: 5000}, async (t) => {
  useThreeggle(t);
  const remoteStart = Date.now() - 1_800_000;
  const start = {...intent("start"), connection: threeggleConnection};
  const timer: TimerV2 = {
    version: 2, timerId: start.timerId, operationId: start.operationId, connection: threeggleConnection,
    state: "remote", start: new Date(remoteStart).toISOString(), claimedAt: remoteStart,
    remote: {provider: "threeggle", entryKey: "entry-1"}, queueId: null, errorCode: null,
  };
  // The tap 20 s ago, on a correct clock; the call arrives only now.
  const tapped = Date.now() - 20_000;
  const stop: TimerIntent = {
    ...intent("stop", timer.remote), connection: threeggleConnection, timerId: timer.timerId,
    start: timer.start, end: new Date(tapped).toISOString(),
  };
  installStore(t, {
    [`users/${uid}`]: {uid, timeTracking: threeggleConnection},
    "configuration/timeTracking": {threeggleEnabled: true},
    [`secrets:timeTrackingTokens/${uid}/revisions/revision-t`]: {apiToken: "threeggle-token"},
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: timer},
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
  });
  const sent: number[] = [];
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(String(init.body)) as {endTime: number}).endTime);
    return unavailable();
  });
  await deployed.timetracking.accept.run({intent: stop, expectedRunning: null, sentAt: tapped, clockOffset: 0, installId: install}, verified);
  assert.deepEqual(sent, [tapped]);
});

test("an online Threeggle stop from a clock running behind sends the tap on the server's clock", {timeout: 5000}, async (t) => {
  useThreeggle(t);
  const remoteStart = Date.now() - 1_800_000;
  const start = {...intent("start"), connection: threeggleConnection};
  const timer: TimerV2 = {
    version: 2, timerId: start.timerId, operationId: start.operationId, connection: threeggleConnection,
    state: "remote", start: new Date(remoteStart).toISOString(), claimedAt: remoteStart,
    remote: {provider: "threeggle", entryKey: "entry-1"}, queueId: null, errorCode: null,
  };
  const tapped = Date.now() - 5000;
  const stop: TimerIntent = {
    ...intent("stop", timer.remote), connection: threeggleConnection, timerId: timer.timerId,
    start: timer.start, end: new Date(tapped - BEHIND).toISOString(),
  };
  const store = installStore(t, {
    [`users/${uid}`]: {uid, timeTracking: threeggleConnection},
    "configuration/timeTracking": {threeggleEnabled: true},
    [`secrets:timeTrackingTokens/${uid}/revisions/revision-t`]: {apiToken: "threeggle-token"},
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: timer},
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
  });
  const sent: number[] = [];
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {action: string; endTime: number};
    assert.equal(body.action, "stop");
    sent.push(body.endTime);
    return unavailable();
  });
  await deployed.timetracking.accept.run({intent: stop, expectedRunning: null, sentAt: Date.now() - BEHIND}, verified);
  assert.equal(sent.length, 1);
  assert.ok(sent[0] >= tapped && sent[0] < tapped + 1000, `${sent[0]} vs ${tapped}`);
  assert.equal(store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`]?.status, "pending");
});

// An offline stop reaches the server as a Firestore batch: its queue row in
// the released shape, and its acknowledgement with the clocks the device
// knew. The worker prepares its request from those on every delivery.
function batchDocs(
  stop: TimerIntent,
  clockOffset: number | undefined,
  startClockOffset: number | undefined = undefined,
): Record<string, Data> {
  return {
    [`users/${uid}/timeTrackingQueue/${stop.operationId}`]: {...initialQueue(stop, Date.parse(stop.end as string))},
    ...ackDoc(stop, {
      ...(clockOffset === undefined ? {} : {clockOffset}),
      ...(startClockOffset === undefined ? {} : {startClockOffset}),
    }),
  };
}

test("a queued Toggl stop of a remote timer prepares its end on the server's clock", async (t) => {
  const running = runningTimer();
  const remoteStart = new Date(Math.floor((Date.now() - 1_800_000) / 1000) * 1000).toISOString();
  const tapped = Date.now() - 60_000;
  const stop: TimerIntent = {...running.stop, start: remoteStart, end: new Date(tapped - BEHIND).toISOString()};
  const stopping: TimerV2 = {
    ...(running.docs[`users/${uid}/books/book`]?.activeTimer as TimerV2),
    start: remoteStart, state: "stopping", operationId: stop.operationId, queueId: stop.operationId,
  };
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {
    ...running.docs,
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: stopping},
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", stopping),
    ...batchDocs(stop, BEHIND),
  });
  let sent = "";
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return json({id: 77, start: remoteStart, duration: -1});
    sent = (JSON.parse(String(init.body)) as {stop: string}).stop;
    return json({id: 77, start: remoteStart, duration: Math.floor((Date.parse(sent) - Date.parse(remoteStart)) / 1000)});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.equal(store.docs[queuePath]?.status, "synced", String(store.docs[queuePath]?.errorCode));
  assert.equal(sent, new Date(tapped).toISOString());
  assert.deepEqual((store.docs[queuePath] as Data).intent, stop);
});

test("a queued Threeggle stop of a remote timer prepares its end on the server's clock", async (t) => {
  useThreeggle(t);
  const remoteStart = Date.now() - 1_800_000;
  const tapped = Date.now() - 60_000;
  const stop: TimerIntent = {
    ...intent("stop", {provider: "threeggle", entryKey: "entry-1"}), connection: threeggleConnection,
    start: new Date(remoteStart).toISOString(), end: new Date(tapped - BEHIND).toISOString(),
  };
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {
    [`users/${uid}`]: {uid, timeTracking: threeggleConnection},
    [`secrets:timeTrackingTokens/${uid}/revisions/revision-t`]: {apiToken: "threeggle-token"},
    ...batchDocs(stop, BEHIND),
  });
  const stops: number[] = [];
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {action: string; endTime: number};
    if (body.action === "entry")
      return json({apiVersion: 1, ok: true, result: {entry: {
        key: "entry-1", version: "v1", description: "The Book", projectId: "reading", startTime: remoteStart, endTime: null,
      }}});
    stops.push(body.endTime);
    return unavailable();
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.deepEqual(stops, [tapped], "not paused as end_before_start");
  assert.equal(store.docs[queuePath]?.status, "pending");
});

test("a queued local interval moves whole onto the server's clock; one without an offset does not", async (t) => {
  for (const [offset, shift] of [[BEHIND, BEHIND], [-BEHIND, -BEHIND], [5_000, 0], [undefined, 0]] as const) {
    const tapped = Date.now() - 600_000;
    const end = tapped - (offset ?? 0);
    const stop: TimerIntent = {...intent("stop"), start: new Date(end - 1_800_000).toISOString(), end: new Date(end).toISOString()};
    const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
    const store = installStore(t, {...baseDocs(), ...batchDocs(stop, offset)});
    let body: {start: string; stop: string} | undefined;
    const fetches = t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as {start: string; stop: string};
      return json({id: 91});
    });
    await queueModule.processTimerQueue(uid, stop.operationId);
    fetches.mock.restore();
    t.mock.reset();
    assert.equal(store.docs[queuePath]?.status, "synced", `offset ${offset}`);
    assert.deepEqual(body && [body.start, body.stop], [
      new Date(Math.floor((Date.parse(stop.start) + shift) / 1000) * 1000).toISOString(),
      new Date(Math.floor((end + shift) / 1000) * 1000).toISOString(),
    ], `offset ${offset}`);
  }
});

// An interval that still ends in the future on the server's clock (a device
// ahead by less than it could be measured, or not measured) is moved back
// whole, so it ends now and keeps its length.
test("a queued local interval ending in the future moves back whole, keeping its length", async (t) => {
  const ahead = 10 * 60_000;
  const end = Date.now() + ahead;
  const stop: TimerIntent = {...intent("stop"), start: new Date(end - 1_800_000).toISOString(), end: new Date(end).toISOString()};
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {...baseDocs(), ...batchDocs(stop, undefined)});
  let body: {start: string; stop: string; duration: number} | undefined;
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as {start: string; stop: string; duration: number};
    return json({id: 91});
  });
  const before = Date.now();
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.equal(store.docs[queuePath]?.status, "synced");
  assert.ok(body);
  assert.ok(Date.parse(body.stop) <= Date.now() && Date.parse(body.stop) >= before - 1000, body.stop);
  assert.equal(body.duration, 1800);
});

// A local timer started on a device an hour ahead and stopped on one two
// hours behind: by the stamps, it stopped before it started.
const HOUR = 3_600_000;
function crossDeviceInterval() {
  const realStart = Date.now() - 2_400_000,
    realEnd = Date.now() - 600_000;
  return {
    realStart,
    realEnd,
    start: new Date(realStart + HOUR).toISOString(),
    end: new Date(realEnd - BEHIND).toISOString(),
  };
}
const seconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();

test("a queued local interval corrects its start by the starting device's clock and its end by the stopping one's", async (t) => {
  const times = crossDeviceInterval();
  const stop: TimerIntent = {...intent("stop"), start: times.start, end: times.end};
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {...baseDocs(), ...batchDocs(stop, BEHIND, -HOUR)});
  let body: {start: string; stop: string} | undefined;
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as {start: string; stop: string};
    return json({id: 91});
  });
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.equal(store.docs[queuePath]?.status, "synced", String(store.docs[queuePath]?.errorCode));
  assert.deepEqual(body && [body.start, body.stop], [seconds(times.realStart), seconds(times.realEnd)]);
});

test("a queued local interval without a start offset corrects its start by the stopping device's clock, as before", async (t) => {
  const times = crossDeviceInterval();
  const stop: TimerIntent = {...intent("stop"), start: times.start, end: times.end};
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  const store = installStore(t, {...baseDocs(), ...batchDocs(stop, BEHIND)});
  const fetches = t.mock.method(global, "fetch", async () => json({id: 91}));
  await queueModule.processTimerQueue(uid, stop.operationId);
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal(store.docs[queuePath]?.status, "terminal");
  assert.equal(store.docs[queuePath]?.errorCode, "invalid_time");
});

test("an accepted local start keeps its device's offset and install beside the timer, never in it", async (t) => {
  const none: Connection = {provider: "none", revision: "none-revision"};
  for (const clock of [{sentAt: Date.now() - BEHIND, installId: install}, {}, {sentAt: Date.now() - BEHIND}]) {
    const start: TimerIntent = {...intent("start"), connection: none, start: new Date(Date.now() - BEHIND).toISOString()};
    const store = installStore(t, {
      [`users/${uid}`]: {uid, timeTracking: none},
      "configuration/timeTracking": {threeggleEnabled: true, timerWriteVersion: 2},
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
      [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
    });
    await deployed.timetracking.accept.run({intent: start, expectedRunning: null, ...clock}, verified);
    const book = store.docs[`users/${uid}/books/book`] as Data & {activeTimer: TimerV2; activeTimerClock: Data | null};
    assert.equal(book.activeTimer.state, "local");
    assert.equal(Object.keys(book.activeTimer).length, 10, "the released timer shape");
    assert.deepEqual((store.docs[`users/${uid}/timerLifecycle/current`] as Data).timer, book.activeTimer);
    if ("installId" in clock) {
      assert.equal(book.activeTimerClock?.timerId, start.timerId);
      assert.equal(book.activeTimerClock?.installId, install);
      const offset = book.activeTimerClock?.startClockOffset as number;
      assert.ok(offset >= BEHIND && offset < BEHIND + 1000, String(offset));
    } else assert.equal(book.activeTimerClock, null, JSON.stringify(clock));
    t.mock.reset();
  }
});

// A request may carry -0, which JSON.parse keeps. Stored as is, the Admin
// SDK would write a double, and a device stopping the timer copies the
// start's offset into an acknowledgement the rules type as int.
test("an accepted local start stores a -0 clock estimate as 0", async (t) => {
  const none: Connection = {provider: "none", revision: "none-revision"};
  const start: TimerIntent = {...intent("start"), connection: none, start: new Date(Date.now() - 1000).toISOString()};
  const store = installStore(t, {
    [`users/${uid}`]: {uid, timeTracking: none},
    "configuration/timeTracking": {threeggleEnabled: true},
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
    [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
  });
  await deployed.timetracking.accept.run({intent: start, expectedRunning: null, sentAt: Date.now() - 1000, clockOffset: -0, installId: install}, verified);
  const offset = (store.docs[`users/${uid}/books/book`] as Data & {activeTimerClock: {startClockOffset: number}}).activeTimerClock.startClockOffset;
  assert.ok(Object.is(offset, 0), Object.is(offset, -0) ? "-0" : String(offset));
});

// Readers match activeTimerClock on timerId, so one left behind is
// harmless, but every server write that ends a timer clears it with the
// timer, as the client's own stop batch does.
test("a synced stop and a terminal remote start clear activeTimerClock with the timer", async (t) => {
  const stale = {timerId: randomUUID(), startClockOffset: -HOUR, installId: randomUUID()};
  {
    const {docs, stop} = runningTimer();
    const stopping: TimerV2 = {
      ...(docs[`users/${uid}/books/book`]?.activeTimer as TimerV2),
      state: "stopping",
      operationId: stop.operationId,
      queueId: stop.operationId,
    };
    const store = installStore(t, {
      ...docs,
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: stopping, activeTimerClock: stale},
      [`users/${uid}/timerLifecycle/current`]: claimV2("book", stopping),
      [`users/${uid}/timeTrackingQueue/${stop.operationId}`]: {...initialQueue(stop, Date.now()), rowCounted: true},
      ...ackDoc(stop),
    });
    t.mock.method(global, "fetch", async (_url: string, init: RequestInit) =>
      init.method === "GET" ? json({id: 77, start: stop.start, duration: -1}) : json({id: 77, start: stop.start, duration: 600}));
    await queueModule.processTimerQueue(uid, stop.operationId);
    assert.equal(store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`]?.status, "synced");
    const book = store.docs[`users/${uid}/books/book`] as Data;
    assert.equal(book.activeTimer, null);
    assert.equal(book.activeTimerClock, null, "the synced stop clears the start clock");
    t.mock.reset();
  }
  {
    const store = installStore(t, {
      ...baseDocs(),
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
      [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
    });
    const start = intent("start");
    const claimed = await queueModule.acceptTimerIntent(uid, start, null, queueModule.NO_REQUEST_CLOCK);
    assert.ok(claimed);
    // One left behind by a released client's earlier timer.
    (store.docs[`users/${uid}/books/book`] as Data).activeTimerClock = stale;
    t.mock.method(global, "fetch", async () => new Response("", {status: 400}));
    await queueModule.processTimerQueue(uid, start.operationId, {...claimed, token: "toggl-token"});
    assert.equal(store.docs[`users/${uid}/timeTrackingQueue/${start.operationId}`]?.status, "terminal");
    const book = store.docs[`users/${uid}/books/book`] as Data;
    assert.equal(book.activeTimer, null);
    assert.equal(book.activeTimerClock, null, "the failed start clears the start clock");
  }
});

test("an accepted remote start keeps no start clock: its start is the provider's", async (t) => {
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
    [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
  });
  const start = intent("start");
  t.mock.method(global, "fetch", async () => new Response("", {status: 429}));
  await deployed.timetracking.accept.run({intent: start, expectedRunning: null, sentAt: Date.now() - BEHIND, installId: install}, verified);
  const book = store.docs[`users/${uid}/books/book`] as Data & {activeTimer: TimerV2};
  assert.equal(book.activeTimer.state, "starting");
  assert.equal(book.activeTimerClock, null);
  assert.equal(Object.hasOwn(store.docs[ackPath(start)] as Data, "clockOffset"), false, "a start's acknowledgement has no clock");
});

test("an accepted stop of a local timer started elsewhere carries the start's offset to its export", async (t) => {
  const times = crossDeviceInterval();
  const started = intent("start");
  const timer: TimerV2 = {
    version: 2, timerId: started.timerId, operationId: started.operationId, connection,
    state: "local", start: times.start, claimedAt: Date.parse(times.start), remote: null,
    queueId: null, errorCode: null,
  };
  const stop: TimerIntent = {...intent("stop"), timerId: timer.timerId, start: times.start, end: times.end};
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {
      title: "The Book", activeTimer: timer,
      activeTimerClock: {timerId: timer.timerId, startClockOffset: -HOUR, installId: randomUUID()},
    },
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
  });
  let body: {start: string; stop: string} | undefined;
  t.mock.method(global, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as {start: string; stop: string};
    return json({id: 91});
  });
  // Sent now from the stopping device, two hours behind.
  await deployed.timetracking.accept.run({intent: stop, expectedRunning: null, sentAt: Date.now() - BEHIND, installId: install}, verified);
  const queuePath = `users/${uid}/timeTrackingQueue/${stop.operationId}`;
  assert.equal((store.docs[ackPath(stop)] as Data).startClockOffset, -HOUR);
  assert.deepEqual(Object.keys(store.docs[queuePath] as Data).sort(), RELEASED_ROW_KEYS);
  assert.equal(store.docs[queuePath]?.status, "synced", String(store.docs[queuePath]?.errorCode));
  const book = store.docs[`users/${uid}/books/book`] as Data;
  assert.equal(book.activeTimer, null);
  assert.equal(book.activeTimerClock, null, "the stop clears the start clock");
  assert.ok(body);
  assert.equal(body.start, seconds(times.realStart));
  // The bound includes the call's few ms of transit.
  assert.ok(Math.abs(Date.parse(body.stop) - times.realEnd) < 2000, `${body.stop} vs ${new Date(times.realEnd).toISOString()}`);
});

test("a start clock left by an earlier timer is not the running timer's", async (t) => {
  const times = crossDeviceInterval();
  const started = intent("start");
  const timer: TimerV2 = {
    version: 2, timerId: started.timerId, operationId: started.operationId, connection,
    state: "local", start: times.start, claimedAt: Date.parse(times.start), remote: null,
    queueId: null, errorCode: null,
  };
  const stop: TimerIntent = {...intent("stop"), timerId: timer.timerId, start: times.start, end: times.end};
  const store = installStore(t, {
    ...baseDocs(),
    [`users/${uid}/books/book`]: {
      title: "The Book", activeTimer: timer,
      activeTimerClock: {timerId: randomUUID(), startClockOffset: -HOUR, installId: randomUUID()},
    },
    [`users/${uid}/timerLifecycle/current`]: claimV2("book", timer),
  });
  t.mock.method(global, "fetch", async () => json({id: 91}));
  await deployed.timetracking.accept.run({intent: stop, expectedRunning: null, sentAt: Date.now() - BEHIND, installId: install}, verified);
  assert.equal(Object.hasOwn(store.docs[ackPath(stop)] as Data, "startClockOffset"), false);
  assert.equal(store.docs[`users/${uid}/timeTrackingQueue/${stop.operationId}`]?.errorCode, "invalid_time");
});

// configuration/timeTracking is the Threeggle kill switch: off, or missing,
// refuses a new Threeggle start before anything is written or sent.
test("the kill switch refuses a Threeggle start unless it is on, writing nothing", async (t) => {
  for (const controls of [{threeggleEnabled: false}, undefined, {threeggleEnabled: false, timerWriteVersion: 2}, {threeggleEnabled: true}]) {
    const docs = {
      [`users/${uid}`]: {uid, timeTracking: threeggleConnection},
      "configuration/timeTracking": controls,
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
      [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
    };
    const store = installStore(t, docs);
    const start: TimerIntent = {...intent("start"), connection: threeggleConnection};
    const accepting = queueModule.acceptTimerIntent(uid, start, null, queueModule.NO_REQUEST_CLOCK);
    if (controls?.threeggleEnabled) {
      assert.equal((await accepting)?.item.status, "processing");
      assert.equal((store.docs[`users/${uid}/books/book`]?.activeTimer as TimerV2).state, "starting");
    } else {
      await assert.rejects(accepting, {code: "failed-precondition", message: /temporarily unavailable/}, JSON.stringify(controls));
      assert.equal(store.written.size, 0, JSON.stringify(controls));
    }
    t.mock.reset();
  }
});

test("acceptAndDeliver propagates coldStart identically to accept_timing and queue_timing", async (t) => {
  useThreeggle(t);
  for (const coldStart of [false, true]) {
    const start: TimerIntent = {...intent("start"), connection: threeggleConnection};
    installStore(t, {
      ...baseDocs(),
      [`users/${uid}`]: {uid, timeTracking: threeggleConnection},
      "configuration/timeTracking": {threeggleEnabled: true},
      [`users/${uid}/books/book`]: {title: "The Book", activeTimer: null},
      [`users/${uid}/timerLifecycle/current`]: {version: 2, state: "idle", cleared: null},
    });
    t.mock.method(global, "fetch", async () => json({
      apiVersion: 1,
      ok: true,
      result: {entry: {key: "k1", version: "v1", startTime: Date.parse(start.start), endTime: null, description: "The Book"}},
    }));
    const logs: Array<[string, Record<string, unknown>]> = [];
    t.mock.method(logger, "info", (event: string, fields: Record<string, unknown>) => {
      logs.push([event, fields]);
    });
    await queueModule.acceptAndDeliver(uid, start, null, queueModule.NO_REQUEST_CLOCK, coldStart);
    const acceptLog = logs.find(([event]) => event === "timetracking.accept_timing");
    const queueLog = logs.find(([event]) => event === "timetracking.queue_timing");
    assert.ok(acceptLog, `missing accept_timing for coldStart=${coldStart}`);
    assert.ok(queueLog, `missing queue_timing for coldStart=${coldStart}`);
    assert.equal(acceptLog[1].coldStart, coldStart);
    assert.equal(queueLog[1].coldStart, coldStart);
    t.mock.reset();
  }
});

// Connection activation & credential lifecycle tests ported from the retired
// legacy toggl-savetoken/cleartoken suite onto the live timetracking-connect API.
interface ConnectionRef {
  path: string;
  id: string;
  get(): Promise<FakeSnapshot & {ref: ConnectionRef}>;
  set(value: Data): Promise<void>;
  delete(): Promise<void>;
}

function installConnectionStore(t: TestContext) {
  const values = new Map<string, Data>([
    [`users/${uid}`, {uid, email: "owner@example.test"}],
    [`users/${uid}/timerLifecycle/current`, {version: 1, state: "idle", cleared: null}],
  ]);
  const credentials = new Map<string, Data>();
  const writes: string[] = [];
  let staged: () => void = () => {};
  function reference(path: string, secret = false): ConnectionRef {
    const map = secret ? credentials : values;
    const ref: ConnectionRef = {
      path,
      id: path.split("/").at(-1) ?? path,
      get: async () => {
        const value = map.get(path);
        return {
          id: path.split("/").at(-1) ?? path,
          exists: value !== undefined,
          data: () => value,
          get: (field: string) => value?.[field],
          ref,
        };
      },
      set: async (value) => {
        map.set(path, value);
        writes.push(`${secret ? "secret:" : ""}${path}`);
        if (secret) staged();
      },
      delete: async () => {
        map.delete(path);
        writes.push(`delete:${secret ? "secret:" : ""}${path}`);
      },
    };
    return ref;
  }
  t.mock.method(db, "doc", (path: string) => reference(path));
  t.mock.method(secrets, "doc", (path: string) => reference(path, true));
  t.mock.method(db, "collection", (path: string) => {
    const queryRef = {
      where: () => queryRef,
      limit: () => queryRef,
      get: async () => ({size: 0, empty: true, docs: []}),
      path,
    };
    return queryRef;
  });
  t.mock.method(db, "runTransaction", async (work: (tx: unknown) => Promise<unknown>) => {
    const changes: Array<() => void> = [];
    const result = await work({
      get: async (ref: {get(): Promise<unknown>}) => ref.get(),
      set: (ref: ConnectionRef, value: Data) =>
        changes.push(() => { values.set(ref.path, value); writes.push(ref.path); }),
      update: (ref: ConnectionRef, patch: Data) =>
        changes.push(() => {
          const value = {...values.get(ref.path)};
          for (const [key, next] of Object.entries(patch)) {
            if (next instanceof FieldValue && next.isEqual(FieldValue.delete())) delete value[key];
            else value[key] = next;
          }
          values.set(ref.path, value);
          writes.push(ref.path);
        }),
    });
    changes.forEach((apply) => apply());
    return result;
  });
  return {values, credentials, writes, onStage(callback: () => void) { staged = callback; }};
}

function mockTogglConnectionResponses(t: TestContext) {
  t.mock.method(global, "fetch", async (url: string | URL | Request) =>
    String(url).endsWith("/me")
      ? new Response(JSON.stringify({id: 9}), {status: 200})
      : new Response(JSON.stringify([{id: 7, workspace_id: 6, name: "Reading"}]), {status: 200}));
}

function hasError(error: unknown, code: string, message?: RegExp): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code &&
    (message === undefined || ("message" in error && typeof error.message === "string" && message.test(error.message)));
}

test("connect stages credentials before activating a new Toggl revision and never writes the token to the user doc", async (t) => {
  const store = installConnectionStore(t);
  mockTogglConnectionResponses(t);
  const result = await deployed.timetracking.connect.run(
    {provider: "toggl", token: "valid-token", expectedRevision: "legacy"},
    verified,
  ) as {connection: Connection};
  assert.equal(result.connection.provider, "toggl");
  assert.equal(result.connection.accountId, "9");
  assert.equal(result.connection.workspaceId, 6);
  assert.equal(result.connection.projectId, 7);
  const user = store.values.get(`users/${uid}`);
  assert.ok(user);
  assert.equal(store.credentials.get(`timeTrackingTokens/${uid}/revisions/${result.connection.revision}`)?.apiToken, "valid-token");
  assert.ok(store.writes.findIndex((path) => path.startsWith("secret:")) < store.writes.lastIndexOf(`users/${uid}`));
  assert.equal(JSON.stringify(user).includes("valid-token"), false);
});

test("connect refuses unverified accounts before touching credentials or quota", async (t) => {
  const store = installConnectionStore(t);
  await assert.rejects(
    deployed.timetracking.connect.run({provider: "toggl", token: "valid-token", expectedRevision: "legacy"}, {auth: {uid, token: {}}}),
    (error) => hasError(error, "failed-precondition", /Verify your email/),
  );
  assert.equal(store.writes.length, 0);
});

test("connect rate-limits connection validation before making outbound calls", async (t) => {
  const store = installConnectionStore(t);
  store.values.set(`users/${uid}/functionQuotas/timeTrackingConnection`, {windowStartedAt: Timestamp.now(), count: 10});
  await assert.rejects(
    deployed.timetracking.connect.run({provider: "toggl", token: "valid-token", expectedRevision: "legacy"}, verified),
    (error) => hasError(error, "resource-exhausted"),
  );
  assert.equal(store.credentials.size, 0);
});

test("connect in the Functions emulator initializes a deterministic Toggl project without outbound fetch", async (t) => {
  const previous = process.env.FUNCTIONS_EMULATOR;
  process.env.FUNCTIONS_EMULATOR = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.FUNCTIONS_EMULATOR;
    else process.env.FUNCTIONS_EMULATOR = previous;
  });
  t.mock.method(global, "fetch", async () => { throw new Error("The Functions emulator must not make an outbound fetch."); });
  const store = installConnectionStore(t);
  const result = await deployed.timetracking.connect.run(
    {provider: "toggl", token: "snapshot-token", expectedRevision: "legacy"},
    verified,
  ) as {connection: Connection};
  assert.equal(result.connection.provider, "toggl");
  assert.equal(result.connection.workspaceId, 900001);
  assert.equal(result.connection.projectId, 900002);
  assert.equal(store.credentials.size, 1);
});

test("disconnect changes the default database revision before removing the old credential", async (t) => {
  const store = installConnectionStore(t);
  store.values.set(`users/${uid}`, {
    uid,
    toggl: {workspaceId: 3, projectId: 4},
    timeTracking: {provider: "toggl", revision: "old", accountId: "9", workspaceId: 3, projectId: 4},
  });
  store.credentials.set(`timeTrackingTokens/${uid}/revisions/old`, {apiToken: "token"});
  const result = await deployed.timetracking.connect.run({provider: "none", expectedRevision: "old"}, verified) as {connection: Connection};
  assert.equal(result.connection.provider, "none");
  assert.equal(store.credentials.size, 0);
  assert.ok(store.writes.indexOf(`users/${uid}`) < store.writes.indexOf(`delete:secret:timeTrackingTokens/${uid}/revisions/old`));
});

test("a token staged during account deletion is removed without activating it", async (t) => {
  const store = installConnectionStore(t);
  mockTogglConnectionResponses(t);
  store.onStage(() => store.values.set(`users/${uid}`, {uid, deletedAt: Timestamp.now()}));
  await assert.rejects(
    deployed.timetracking.connect.run({provider: "toggl", token: "valid-token", expectedRevision: "legacy"}, verified),
    (error) => hasError(error, "failed-precondition", /deleted/),
  );
  assert.equal(store.credentials.size, 0);
});

test("a running timer prevents disconnect and retains the credential", async (t) => {
  const store = installConnectionStore(t);
  store.values.set(`users/${uid}`, {uid, toggl: {workspaceId: 3, projectId: 4}});
  store.values.set(`users/${uid}/timerLifecycle/current`, {version: 1, state: "starting"});
  store.credentials.set(`togglTokens/${uid}`, {apiToken: "token"});
  await assert.rejects(
    deployed.timetracking.connect.run({provider: "none", expectedRevision: "legacy"}, verified),
    (error) => hasError(error, "failed-precondition", /Stop your timer/),
  );
  assert.equal(store.credentials.size, 1);
});
