import './setup.ts';
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  effectiveConnection,
  initialQueue,
  decodeQueueV2,
  claimV2,
  NO_CLOCK,
  operationAck,
  stopClockFields,
} from "../shared/timeTracking.ts";
import type {
  Connection,
  QueueV2,
  StopClock,
  TimerIntent,
  TimerV2,
} from "../shared/timeTracking.ts";
import { decodeTimeTrackingRequest } from "../shared/time-tracking-api.ts";
import { readAsReleased } from "./released-66e0232/readers.ts";
import type {
  TimeTrackingEntry,
  TimeTrackingResponse,
} from "../shared/time-tracking-api.ts";
const requireFunctions = createRequire(
  new URL("../functions/package.json", import.meta.url),
);
requireFunctions("./lib/functions/src");
const { getFirestore } = requireFunctions(
  "firebase-admin/firestore",
) as typeof import("firebase-admin/firestore");
type RequestClock = { offset: number | null; installId: string | null };
type ClaimedRow = { item: QueueV2; clock: StopClock };
const {
  acceptTimerIntent: acceptWithClock,
  acceptAndDeliver: deliverWithClock,
  processTimerQueue,
  NO_REQUEST_CLOCK,
} = requireFunctions("./lib/functions/src/timeTrackingQueue") as {
  acceptTimerIntent: (
    uid: string,
    intent: TimerIntent,
    expected: { key: string; version: string } | null,
    clock: RequestClock,
  ) => Promise<ClaimedRow | null>;
  acceptAndDeliver: (
    uid: string,
    intent: TimerIntent,
    expected: { key: string; version: string } | null,
    clock: RequestClock,
  ) => Promise<void>;
  processTimerQueue: (
    uid: string,
    id: string,
    inline?: ClaimedRow & { token: string | null },
  ) => Promise<void>;
  NO_REQUEST_CLOCK: RequestClock;
};
// The callables' entry points for a request that measured no clock.
const acceptTimerIntent = (
  uid: string,
  intent: TimerIntent,
  expected: { key: string; version: string } | null,
) => acceptWithClock(uid, intent, expected, NO_REQUEST_CLOCK);
const acceptAndDeliver = (
  uid: string,
  intent: TimerIntent,
  expected: { key: string; version: string } | null,
) => deliverWithClock(uid, intent, expected, NO_REQUEST_CLOCK);
const { activateConnection } = requireFunctions(
  "./lib/functions/src/timeTrackingConnections",
) as {
  activateConnection: (
    uid: string,
    input:
      | { provider: "none"; expectedRevision: string }
      | { provider: "threeggle"; token: string; projectId: string; expectedRevision: string },
  ) => Promise<Connection>;
};
const {
  retryTimerOperation,
  retryAsNewExport,
  acknowledgeLegacyTogglFailure,
  acknowledgeRecoveredReading,
  clearReviewedTimer,
} = requireFunctions("./lib/functions/src/timeTrackingRecovery") as {
  retryTimerOperation: (uid: string, id: string) => Promise<void>;
  retryAsNewExport: (
    uid: string,
    source: string,
    intent: TimerIntent,
    project?: string,
  ) => Promise<void>;
  acknowledgeLegacyTogglFailure: (uid: string, id: string) => Promise<void>;
  acknowledgeRecoveredReading: (uid: string, id: string) => Promise<void>;
  clearReviewedTimer: (uid: string, intent: TimerIntent) => Promise<void>;
};
const db = getFirestore(),
  secrets = getFirestore("secrets"),
  uid = `threeggle-emulator-${randomUUID()}`;
const user = db.doc(`users/${uid}`),
  claim = user.collection("timerLifecycle").doc("current"),
  book = user.collection("books").doc("book");
const connection: Connection = {
  provider: "threeggle",
  revision: "revision-a",
  serviceId: "test-service",
  accountId: "test-account",
  projectId: "reading",
};
const queue = (id: string) => user.collection("timeTrackingQueue").doc(id);
// A queue row as a device writes it: beside its acknowledgement, which
// carries an offline stop's measured clocks.
async function storeRow(
  stored: TimerIntent,
  row: Record<string, unknown> = initialQueue(stored, Date.now()),
  clock: StopClock = NO_CLOCK,
) {
  await user
    .collection("timerOperations")
    .doc(stored.operationId)
    .set({ ...operationAck(stored, Date.now()), intent: stored, ...stopClockFields(clock) });
  await queue(stored.operationId).set(row);
}
const intent = (action: "start" | "stop" = "start"): TimerIntent => ({
  version: 2,
  action,
  operationId: randomUUID(),
  timerId: randomUUID(),
  bookId: "book",
  connection,
  start: new Date(Date.now() - 60000).toISOString(),
  end: action === "stop" ? new Date(Date.now() - 1000).toISOString() : null,
  description: "Private reading title",
  remote: null,
});
const entry = (key = "remote-1"): TimeTrackingEntry => ({
  key,
  version: "v1",
  description: "Private reading title",
  projectId: "reading",
  startTime: Date.now() - 60000,
  endTime: null,
});
const json = (value: TimeTrackingResponse, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Retry-After": "1" },
  });
const savedEnv = {
  url: process.env.THREEGGLE_API_URL,
  emulator: process.env.FUNCTIONS_EMULATOR,
  local: process.env.THREEGGLE_LOCAL_MODE,
};
before(async () => {
  process.env.THREEGGLE_API_URL =
    "https://integration.invalid/api/time-tracking/v1";
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.THREEGGLE_LOCAL_MODE;
  await db
    .doc("configuration/timeTracking")
    .set({ threeggleEnabled: true });
});
beforeEach(async () => {
  await db.recursiveDelete(user);
  await user.set({
    uid,
    email: "timer@example.test",
    timeTracking: connection,
  });
  await claim.set({ version: 1, state: "idle", cleared: null });
  await book.set({ title: "Private reading title", activeTimer: null });
  await secrets
    .doc(`timeTrackingTokens/${uid}/revisions/revision-a`)
    .set({ apiToken: "isolated-test-token" });
});
after(async () => {
  await db.recursiveDelete(user);
  await secrets.recursiveDelete(secrets.doc(`timeTrackingTokens/${uid}`));
  for (const [name, value] of [
    ["THREEGGLE_API_URL", savedEnv.url],
    ["FUNCTIONS_EMULATOR", savedEnv.emulator],
    ["THREEGGLE_LOCAL_MODE", savedEnv.local],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("online start/stop each has its own retained receipt and releases only the matching timer", async (t) => {
  const remote = entry();
  let calls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      assert.equal(options.redirect, "error");
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request);
      calls++;
      // An inline delivery's receipt is current, and an online stop targets
      // its entry directly: neither needs an entry lookup.
      assert.ok(request.action === "start" || request.action === "stop");
      return json({
        apiVersion: 1,
        ok: true,
        requestId: request.requestId,
        result: {
          disposition: request.action === "start" ? "started" : "stopped",
          ...(request.action === "start" ? { previousEntry: null } : {}),
          entry: {
            ...remote,
            endTime: request.action === "stop" ? request.endTime : null,
          },
        },
      });
    },
  );
  const start = intent();
  await acceptAndDeliver(uid, start, null);
  await acceptAndDeliver(uid, start, null);
  assert.equal(calls, 1);
  assert.equal(
    (await book.get()).get("activeTimer.remote.entryKey"),
    remote.key,
  );
  const stop: TimerIntent = {
    ...start,
    action: "stop",
    operationId: randomUUID(),
    start: new Date(remote.startTime).toISOString(),
    end: new Date().toISOString(),
    remote: { provider: "threeggle", entryKey: remote.key },
  };
  await acceptAndDeliver(uid, stop, null);
  assert.equal(calls, 2);
  assert.equal((await book.get()).get("activeTimer"), null);
  assert.equal((await claim.get()).get("state"), "idle");
  assert.equal((await queue(start.operationId).get()).get("status"), "synced");
  assert.equal((await queue(stop.operationId).get()).get("status"), "synced");
  assert.equal((await user.collection("timerOperations").get()).size, 2);
});
test("start context skips project discovery while settings can still request it", async (t) => {
  const { inspectThreeggle } = requireFunctions(
    "./lib/functions/src/timeTrackingConnections",
  ) as {
    inspectThreeggle: (
      token: string,
      includeProjects?: boolean,
    ) => Promise<{ projects: { id: string; name: string }[] }>;
  };
  const actions: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request);
      actions.push(request.action);
      if (request.action === "projects")
        return json({
          apiVersion: 1,
          ok: true,
          result: { projects: [{ id: "reading", name: "Reading" }] },
        });
      assert.equal(request.action, "context");
      return json({
        apiVersion: 1,
        ok: true,
        result: {
          serviceId: "test-service",
          accountId: "test-account",
          actions: [
            "context",
            "projects",
            "entry",
            "operation",
            "start",
            "stop",
            "create_interval",
          ],
          serverTime: Date.now(),
          current: null,
          readiness: "ready",
          limits: {
            maxIntervalDurationMs: 2678400000,
            maxOverlapReadDocuments: 256,
          },
        },
      });
    },
  );
  assert.deepEqual(
    (await inspectThreeggle("isolated-test-token", false)).projects,
    [],
  );
  assert.deepEqual(actions, ["context"]);
  assert.deepEqual((await inspectThreeggle("isolated-test-token")).projects, [
    { id: "reading", name: "Reading" },
  ]);
  assert.deepEqual(actions, ["context", "context", "projects"]);
});
for (const state of ["running", "completed", "deleted"] as const) {
  test(`recovered Threeggle start reconciles the current ${state} entry`, async (t) => {
    const start = intent();
    const original = entry();
    const current: TimeTrackingEntry = {
      ...original,
      version: "edited",
      description: "Externally edited title",
      projectId: null,
      startTime: original.startTime - 300000,
      endTime: state === "completed" ? original.startTime + 30000 : null,
    };
    const receipt: TimeTrackingResponse = {
      apiVersion: 1,
      ok: true,
      requestId: start.operationId,
      result: { disposition: "started", entry: original, previousEntry: null },
    };
    const requests: string[] = [];
    const actions: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, options: RequestInit) => {
        const request = decodeTimeTrackingRequest(
          JSON.parse(String(options.body)),
        );
        assert.ok(request);
        actions.push(request.action);
        if (request.action === "start") {
          requests.push(String(options.body));
          if (requests.length === 1)
            throw new TypeError("Lost committed start response");
          return json(receipt);
        }
        assert.equal(request.action, "entry");
        assert.ok(request.action === "entry");
        assert.equal(request.entryKey, original.key);
        assert.equal((await book.get()).get("activeTimer.state"), "starting");
        return state === "deleted"
          ? json(
              {
                apiVersion: 1,
                ok: false,
                error: { code: "entry_not_found", message: "Deleted" },
              },
              404,
            )
          : json({ apiVersion: 1, ok: true, result: { entry: current } });
      },
    );
    await acceptAndDeliver(uid, start, null);
    assert.equal(
      (await queue(start.operationId).get()).get("status"),
      "pending",
    );
    await queue(start.operationId).update({ retryAt: null });
    await processTimerQueue(uid, start.operationId);
    assert.deepEqual(actions, ["start", "start", "entry"]);
    assert.equal(requests[0], requests[1]);
    const row = await queue(start.operationId).get();
    const result = await user
      .collection("timeTrackingResults")
      .doc(start.operationId)
      .get();
    assert.deepEqual(result.get("response"), receipt);
    if (state === "deleted") {
      assert.equal(row.get("status"), "terminal");
      assert.equal(row.get("errorCode"), "entry_not_found");
      assert.equal(result.get("observation.error.code"), "entry_not_found");
      assert.equal(result.get("interval"), undefined);
    } else {
      assert.equal(row.get("status"), "synced");
      assert.deepEqual(result.get("observation.result.entry"), current);
    }
    if (state === "running") {
      assert.equal((await book.get()).get("activeTimer.state"), "remote");
      assert.equal(
        (await book.get()).get("activeTimer.start"),
        new Date(current.startTime).toISOString(),
      );
      assert.equal(
        (await claim.get()).get("timer.remote.entryKey"),
        original.key,
      );
    } else {
      assert.equal((await book.get()).get("activeTimer"), null);
      assert.equal((await claim.get()).get("state"), "idle");
      if (state === "completed") {
        assert.equal(result.get("readingPending"), true);
        assert.equal(result.get("bookId"), start.bookId);
        assert.deepEqual(result.get("interval"), {
          start: new Date(current.startTime).toISOString(),
          end: new Date(current.endTime!).toISOString(),
        });
        await assert.rejects(
          acknowledgeRecoveredReading(uid, randomUUID()),
          /No completed reading/,
        );
        await acknowledgeRecoveredReading(uid, start.operationId);
        const acknowledged = await result.ref.get();
        assert.equal(acknowledged.get("readingPending"), false);
        assert.deepEqual(acknowledged.get("response"), receipt);
        await acknowledgeRecoveredReading(uid, start.operationId);
        assert.equal(
          (await result.ref.get()).get("readingAcknowledgedAt"),
          acknowledged.get("readingAcknowledgedAt"),
        );
      }
      // Re-delivery cannot recreate the old entry or acquire a new timer claim.
      await processTimerQueue(uid, start.operationId);
      assert.deepEqual(actions, ["start", "start", "entry"]);
      await acceptTimerIntent(uid, intent(), null);
    }
  });
}

for (const failure of ["unauthorized", "unavailable", "wrong_entry"] as const) {
  test(`a ${failure} start lookup cannot promote a stale receipt, including after retry reset`, async (t) => {
    const start = intent();
    const original = entry();
    const current = { ...original, endTime: original.startTime + 30000 };
    let lookups = 0;
    const requests: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, options: RequestInit) => {
        const request = decodeTimeTrackingRequest(
          JSON.parse(String(options.body)),
        );
        assert.ok(request);
        if (request.action === "start") {
          requests.push(String(options.body));
          // The first delivery commits but loses its response, so every
          // later receipt is a replay that must be checked.
          if (requests.length === 1)
            throw new TypeError("Lost committed start response");
          return json({
            apiVersion: 1,
            ok: true,
            requestId: request.requestId,
            result: {
              disposition: "started",
              entry: original,
              previousEntry: null,
            },
          });
        }
        assert.equal(request.action, "entry");
        lookups++;
        if (lookups === 1) {
          if (failure === "wrong_entry")
            return json({
              apiVersion: 1,
              ok: true,
              result: { entry: entry("unrelated") },
            });
          return json(
            {
              apiVersion: 1,
              ok: false,
              error: {
                code:
                  failure === "unauthorized" ? "unauthorized" : "rate_limited",
                message: "Lookup unavailable",
              },
            },
            failure === "unauthorized" ? 401 : 429,
          );
        }
        return json({ apiVersion: 1, ok: true, result: { entry: current } });
      },
    );
    await acceptAndDeliver(uid, start, null);
    assert.equal(lookups, 0);
    assert.equal(
      (await queue(start.operationId).get()).get("status"),
      "pending",
    );
    await queue(start.operationId).update({ retryAt: null });
    await processTimerQueue(uid, start.operationId);
    assert.equal((await book.get()).get("activeTimer.state"), "starting");
    assert.equal(
      (await queue(start.operationId).get()).get("status"),
      failure === "unauthorized" ? "paused" : "pending",
    );
    await queue(start.operationId).update({ retryAt: null });
    await retryTimerOperation(uid, start.operationId);
    if (failure === "unauthorized")
      assert.equal((await queue(start.operationId).get()).get("attempts"), 0);
    await processTimerQueue(uid, start.operationId);
    assert.equal(lookups, 2);
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests).size, 1);
    assert.equal(
      (await queue(start.operationId).get()).get("status"),
      "synced",
    );
    assert.equal((await book.get()).get("activeTimer"), null);
    assert.equal((await claim.get()).get("state"), "idle");
  });
}

test("a lost response replays the identical frozen request without a new timer or interval", async (t) => {
  const original = intent("stop");
  await storeRow(original, initialQueue(original, Date.now()));
  const sent: string[] = [];
  let first = true;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      sent.push(String(options.body));
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request && request.action === "create_interval");
      if (first) {
        first = false;
        throw new TypeError("Lost response after remote commit");
      }
      return json({
        apiVersion: 1,
        ok: true,
        requestId: request.requestId,
        result: {
          disposition: "created",
          entry: {
            ...entry(),
            startTime: request.startTime,
            endTime: request.endTime,
          },
        },
      });
    },
  );
  await processTimerQueue(uid, original.operationId);
  assert.equal(
    (await queue(original.operationId).get()).get("status"),
    "pending",
  );
  await queue(original.operationId).update({ retryAt: null });
  await processTimerQueue(uid, original.operationId);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(
    (await queue(original.operationId).get()).get("status"),
    "synced",
  );
});
test("missing credentials pause visibly and cannot redirect saved work to another connection", async () => {
  const original = intent("stop");
  await storeRow(original, initialQueue(original, Date.now()));
  await secrets.doc(`timeTrackingTokens/${uid}/revisions/revision-a`).delete();
  await processTimerQueue(uid, original.operationId);
  const paused = decodeQueueV2(
    (await queue(original.operationId).get()).data(),
  );
  assert.equal(paused.status, "paused");
  assert.equal(paused.errorCode, "credential_missing");
  await assert.rejects(
    activateConnection(uid, {
      provider: "none",
      expectedRevision: "revision-a",
    }),
    /resolve queued activity/,
  );
  await user.update({ timeTracking: { provider: "none", revision: "new" } });
  await assert.rejects(
    retryTimerOperation(uid, original.operationId),
    /connection changed/,
  );
});
test("connection changes and simultaneous starts serialize against the same claim", async () => {
  const starts = [intent(), intent()];
  const results = await Promise.allSettled(
    starts.map((value) => acceptTimerIntent(uid, value, null)),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  await assert.rejects(
    activateConnection(uid, {
      provider: "none",
      expectedRevision: "revision-a",
    }),
    /Stop your timer/,
  );
  assert.equal((await user.get()).get("timeTracking.provider"), "threeggle");
});
test("a rejected export gets exactly one reviewed successor while preserving its connection", async (t) => {
  const original = intent("stop"),
    row = {
      ...initialQueue(original, Date.now()),
      status: "terminal",
      errorCode: "project_unavailable",
    };
  await storeRow(original, row);
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request);
      if (request.action === "context")
        return json({
          apiVersion: 1,
          ok: true,
          result: {
            serviceId: connection.serviceId,
            accountId: connection.accountId,
            actions: [
              "context",
              "projects",
              "start",
              "stop",
              "create_interval",
              "entry",
              "operation",
            ],
            serverTime: Date.now(),
            current: null,
            readiness: "ready",
            limits: {
              maxIntervalDurationMs: 2678400000,
              maxOverlapReadDocuments: 256,
            },
          },
        });
      return json({
        apiVersion: 1,
        ok: true,
        result: { projects: [{ id: "new-reading", name: "New Reading" }] },
      });
    },
  );
  const replacement = { ...original, operationId: randomUUID() };
  await retryAsNewExport(uid, original.operationId, replacement, "new-reading");
  await retryAsNewExport(uid, original.operationId, replacement, "new-reading");
  await assert.rejects(
    retryAsNewExport(
      uid,
      original.operationId,
      { ...replacement, operationId: randomUUID() },
      "new-reading",
    ),
    /already has a replacement/,
  );
  const successor = decodeQueueV2(
    (await queue(replacement.operationId).get()).data(),
  );
  assert.deepEqual(successor.intent.connection, connection);
  assert.equal(successor.prepared?.provider, "threeggle");
  assert.equal(
    (await queue(replacement.operationId).get()).get(
      "prepared.request.projectId",
    ),
    "new-reading",
  );
});
test("disable controls preserve stops and replay while blocking new Threeggle starts", async () => {
  const start = intent();
  await acceptTimerIntent(uid, start, null);
  await db
    .doc("configuration/timeTracking")
    .update({ threeggleEnabled: false });
  await assert.rejects(
    acceptTimerIntent(uid, intent(), null),
    /temporarily unavailable/,
  );
  await acceptTimerIntent(uid, start, null);
  await db.doc("configuration/timeTracking").update({ threeggleEnabled: true });
});
test("a stored timerWriteVersion changes nothing; a missing controls document refuses only Threeggle", async (t) => {
  const controls = db.doc("configuration/timeTracking");
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    const request = decodeTimeTrackingRequest(JSON.parse(String(options.body)));
    assert.ok(request);
    if (request.action === "projects")
      return json({ apiVersion: 1, ok: true, result: { projects: [{ id: "reading", name: "Reading" }] } });
    assert.equal(request.action, "context");
    return json({
      apiVersion: 1,
      ok: true,
      result: {
        serviceId: "test-service",
        accountId: "test-account",
        actions: ["context", "projects", "entry", "operation", "start", "stop", "create_interval"],
        serverTime: Date.now(),
        current: null,
        readiness: "ready",
        limits: { maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256 },
      },
    });
  });
  const reconnect = async () =>
    activateConnection(uid, {
      provider: "threeggle",
      token: "isolated-test-token",
      projectId: "reading",
      expectedRevision: effectiveConnection((await user.get()).data()).revision,
    });
  try {
    await controls.delete();
    // None (and Toggl) starts never read the controls.
    const none: Connection = { provider: "none", revision: "none-controls" };
    await user.update({ timeTracking: none });
    const local: TimerIntent = { ...intent(), connection: none };
    await acceptTimerIntent(uid, local, null);
    assert.equal((await book.get()).get("activeTimer.operationId"), local.operationId);
    await book.update({ activeTimer: null });
    await claim.set({ version: 1, state: "idle", cleared: null });
    await user.update({ timeTracking: connection });

    await assert.rejects(reconnect(), /has not been enabled/);
    await assert.rejects(
      acceptTimerIntent(uid, intent(), null),
      /temporarily unavailable/,
    );

    // The retired v1 value used to refuse every start and connection.
    await controls.set({ timerWriteVersion: 1, threeggleEnabled: true });
    const next = await reconnect();
    const start: TimerIntent = { ...intent(), connection: next };
    assert.ok(await acceptTimerIntent(uid, start, null));
    assert.equal((await book.get()).get("activeTimer.operationId"), start.operationId);
  } finally {
    await controls.set({ threeggleEnabled: true });
  }
});
test("legacy acknowledgements are terminal, immutable and reject retryable creates", async () => {
  const { Timestamp } = requireFunctions(
    "firebase-admin/firestore",
  ) as typeof import("firebase-admin/firestore");
  const base = {
    type: "create",
    bookTitle: "Private reading title",
    start: "2026-09-13T12:00:00.000Z",
    stop: "2026-09-13T12:30:00.000Z",
    createdAt: Timestamp.now(),
    claimedAt: Timestamp.now(),
    attempts: 5,
    status: "error",
    error: "failed",
  };
  const legacy = user.collection("togglQueue").doc("legacy");
  await legacy.set(base);
  await acknowledgeLegacyTogglFailure(uid, "legacy");
  const time = (await legacy.get()).get("legacyResolution.acknowledgedAt");
  await acknowledgeLegacyTogglFailure(uid, "legacy");
  assert.deepEqual(
    (await legacy.get()).get("legacyResolution.acknowledgedAt"),
    time,
  );
  assert.equal((await legacy.get()).get("status"), "acknowledged");
  assert.equal(
    (
      await user
        .collection("togglQueue")
        .where("status", "in", [
          "pending",
          "processing",
          "error",
          "outcome-unknown",
        ])
        .get()
    ).size,
    0,
  );
  await legacy.set({ ...base, attempts: 1 });
  await assert.rejects(
    acknowledgeLegacyTogglFailure(uid, "legacy"),
    /terminal create/,
  );
});

test("an in-flight uncertain create cannot be acknowledged, but a settled one can", async () => {
  const { acknowledgeTimerFailure } = requireFunctions(
    "./lib/functions/src/timeTrackingRecovery",
  ) as { acknowledgeTimerFailure: (uid: string, id: string) => Promise<void> };
  const original = intent("stop");
  await storeRow(original, {
    ...initialQueue(original, Date.now()),
    status: "outcome-unknown",
    attempts: 1,
    claimedAt: Date.now(),
    errorCode: "delivery_unconfirmed",
  });
  await assert.rejects(
    acknowledgeTimerFailure(uid, original.operationId),
    /still be running/,
  );
  await queue(original.operationId).update({ claimedAt: Date.now() - 180001 });
  await acknowledgeTimerFailure(uid, original.operationId);
  assert.equal(
    (await queue(original.operationId).get()).get("resolution"),
    "remote_outcome_checked",
  );
});

test("fast device intervals retain duration, and invalid ordering is never silently repaired", async (t) => {
  const now = Date.now(),
    original = {
      ...intent("stop"),
      start: new Date(now + 60000).toISOString(),
      end: new Date(now + 120000).toISOString(),
    };
  await storeRow(original, initialQueue(original, now));
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request && request.action === "create_interval");
      assert.equal(request.endTime - request.startTime, 60000);
      assert.ok(request.endTime <= Date.now());
      return json({
        apiVersion: 1,
        ok: true,
        requestId: request.requestId,
        result: {
          disposition: "created",
          entry: {
            ...entry(),
            startTime: request.startTime,
            endTime: request.endTime,
          },
        },
      });
    },
  );
  await processTimerQueue(uid, original.operationId);
  assert.equal(
    (await queue(original.operationId).get()).get("intent.end"),
    original.end,
  );
  const invalid = {
    ...original,
    operationId: randomUUID(),
    end: original.start,
  };
  await storeRow(invalid, initialQueue(invalid, now));
  await processTimerQueue(uid, invalid.operationId);
  assert.equal(
    (await queue(invalid.operationId).get()).get("errorCode"),
    "invalid_time",
  );
});

test("a retained acceptance remains replayable after an intentional connection revision change", async () => {
  const local: TimerIntent = {
    ...intent(),
    connection: { provider: "none", revision: "none-a" },
  };
  await user.update({ timeTracking: local.connection });
  await acceptTimerIntent(uid, local, null);
  const stop: TimerIntent = {
    ...local,
    action: "stop",
    operationId: randomUUID(),
    end: new Date().toISOString(),
  };
  await acceptTimerIntent(uid, stop, null);
  await activateConnection(uid, {
    provider: "none",
    expectedRevision: "none-a",
  });
  await acceptTimerIntent(uid, local, null);
  await acceptTimerIntent(uid, stop, null);
  assert.equal((await book.get()).get("activeTimer"), null);
  assert.equal((await user.collection("timerOperations").get()).size, 2);
});

test("a full legacy queue counter no longer defers work: the hourly quota layers are gone", async (t) => {
  const { Timestamp } = requireFunctions(
    "firebase-admin/firestore",
  ) as typeof import("firebase-admin/firestore");
  const original = intent("stop");
  await storeRow(original, initialQueue(original, Date.now()));
  for (const name of ["timeTrackingQueueRows", "timeTrackingQueue"])
    await user
      .collection("functionQuotas")
      .doc(name)
      .set({ count: 61, windowStartedAt: Timestamp.now() });
  const fetches = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Threeggle is unreachable.");
  });
  await processTimerQueue(uid, original.operationId);
  const row = decodeQueueV2((await queue(original.operationId).get()).data());
  assert.equal(fetches.mock.callCount(), 1);
  assert.equal(row.attempts, 1);
  assert.equal(row.rowCounted, true);
  assert.equal(row.errorCode, "delivery_unconfirmed");
});

test("background delivery remains retryable after a deferred operation, even without an open client", async () => {
  const deployed = requireFunctions("./lib/functions/src") as {
    timetracking: { syncqueue: { run: (event: unknown) => Promise<void> } };
  };
  const original = intent("stop"),
    ref = queue(original.operationId);
  await storeRow(original, {
    ...initialQueue(original, Date.now()),
    retryAt: Date.now() + 60000,
  });
  const event = {
    params: { uid, operationId: original.operationId },
    data: { after: await ref.get() },
  };
  await assert.rejects(
    deployed.timetracking.syncqueue.run(event),
    /awaiting its retry window/,
  );
  await ref.update({ status: "terminal", errorCode: "invalid_time" });
  await deployed.timetracking.syncqueue.run(event);
});

// A Threeggle double that records each action and answers start/stop with a
// receipt for `remote`. Lookups and contexts fail the test: the online path
// must not need them.
function onlineThreeggle(
  t: { mock: { method: typeof import("node:test").mock.method } },
  remote: TimeTrackingEntry,
  stop?: (request: { endTime: number }) => Response,
) {
  const actions: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request);
      actions.push(request.action);
      assert.ok(request.action === "start" || request.action === "stop");
      if (request.action === "stop" && stop) return stop(request);
      return json({
        apiVersion: 1,
        ok: true,
        requestId: request.requestId,
        result: {
          disposition: request.action === "start" ? "started" : "stopped",
          ...(request.action === "start" ? { previousEntry: null } : {}),
          entry: {
            ...remote,
            endTime: request.action === "stop" ? request.endTime : null,
          },
        },
      });
    },
  );
  return actions;
}
test("an accepted operation is claimed when created, so the queue trigger never races its callable", async (t) => {
  const deployed = requireFunctions("./lib/functions/src") as {
    timetracking: { syncqueue: { run: (event: unknown) => Promise<void> } };
  };
  const actions = onlineThreeggle(t, entry());
  const start = intent();
  const claimed = await acceptTimerIntent(uid, start, null);
  const ref = queue(start.operationId),
    created = await ref.get();
  assert.ok(claimed);
  assert.equal(created.get("status"), "processing");
  assert.equal(created.get("attempts"), 1);
  assert.equal(created.get("rowCounted"), true);
  assert.equal(created.get("claimedAt"), claimed.item.claimedAt);
  assert.equal(created.get("prepared.request.action"), "start");
  // The create event arrives while the callable holds the lease. The
  // trigger watches the row without a claim transaction or a request, and
  // acknowledges the delivery once the callable has finished it, instead of
  // failing and being redelivered.
  const transactions = t.mock.method(db, "runTransaction");
  const event = {
    params: { uid, operationId: start.operationId },
    data: { after: created },
  };
  const delivery = deployed.timetracking.syncqueue.run(event);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(transactions.mock.callCount(), 0);
  assert.deepEqual(actions, []);
  assert.deepEqual((await ref.get()).data(), created.data());
  await processTimerQueue(uid, start.operationId, {
    ...claimed,
    token: "isolated-test-token",
  });
  await delivery;
  assert.equal((await ref.get()).get("status"), "synced");
  assert.deepEqual(actions, ["start"]);
  // The callable's own record transaction ran; the trigger ran none.
  assert.equal(transactions.mock.callCount(), 1);
});
test("an online start or stop commits two transactions around one Threeggle request", async (t) => {
  const remote = entry();
  const actions = onlineThreeggle(t, remote);
  const transactions = t.mock.method(db, "runTransaction");
  const start = intent();
  await acceptAndDeliver(uid, start, null);
  assert.equal(transactions.mock.callCount(), 2);
  assert.deepEqual(actions, ["start"]);
  assert.equal((await book.get()).get("activeTimer.state"), "remote");
  await acceptAndDeliver(
    uid,
    {
      ...start,
      action: "stop",
      operationId: randomUUID(),
      start: new Date(remote.startTime).toISOString(),
      end: new Date().toISOString(),
      remote: { provider: "threeggle", entryKey: remote.key },
    },
    null,
  );
  assert.equal(transactions.mock.callCount(), 4);
  assert.deepEqual(actions, ["start", "stop"]);
  assert.equal((await book.get()).get("activeTimer"), null);
});
test("an online stop before the remote start pauses for review instead of failing terminally", async (t) => {
  const { original, claimed } = await seedRemoteStop("threeggle");
  const refused: TimeTrackingResponse = {
    apiVersion: 1,
    ok: false,
    requestId: original.operationId,
    error: {
      code: "invalid_time",
      message: "The recorded stop precedes the activity’s current start.",
      details: { entry: entry("repair-target"), reason: "end_before_start" },
    },
  };
  const actions = onlineThreeggle(t, entry("repair-target"), () =>
    json(refused, 400),
  );
  await deliver(original.operationId, claimed);
  assert.deepEqual(actions, ["stop"]);
  const row = await queue(original.operationId).get();
  assert.equal(row.get("status"), "paused");
  assert.equal(row.get("errorCode"), "end_before_start");
  assert.equal((await book.get()).get("activeTimer.state"), "stopping");
});

async function seedRemoteStop(provider: "toggl" | "threeggle", online = true) {
  const selected: Connection =
    provider === "toggl"
      ? {
          provider,
          revision: "revision-a",
          accountId: "1",
          workspaceId: 123,
          projectId: 456,
        }
      : connection;
  await user.update({ timeTracking: selected });
  const original = {
    ...intent("stop"),
    connection: selected,
    start: new Date(Date.now() - 3600000).toISOString(),
    remote:
      provider === "toggl"
        ? ({ provider, entryId: 678 } as const)
        : ({ provider, entryKey: "repair-target" } as const),
  };
  const timer: TimerV2 = {
    version: 2,
    timerId: original.timerId,
    operationId: randomUUID(),
    connection: selected,
    state: "remote",
    start: original.start,
    claimedAt: Date.now() - 3600000,
    remote: original.remote,
    queueId: null,
    errorCode: null,
  };
  await book.update({ activeTimer: timer });
  await claim.set(claimV2("book", timer));
  let claimed: ClaimedRow | null = null;
  if (online) claimed = await acceptTimerIntent(uid, original, null);
  else {
    const stopping: TimerV2 = {
      ...timer,
      state: "stopping",
      operationId: original.operationId,
      queueId: original.operationId,
    };
    await book.update({ activeTimer: stopping });
    await claim.set(claimV2("book", stopping));
    await storeRow(original, initialQueue(original, Date.now()));
  }
  return { original, claimed };
}
// What the accept callable does after accepting: deliver its claim inline.
const deliver = (id: string, claimed: ClaimedRow | null) =>
  processTimerQueue(
    uid,
    id,
    claimed === null
      ? undefined
      : { ...claimed, token: "isolated-test-token" },
  );
for (const online of [true, false])
  test(`${online ? "online" : "offline"} Toggl stop preserves an external completion and its edited interval`, async (t) => {
    const { original, claimed } = await seedRemoteStop("toggl", online);
    const edited = {
      id: 678,
      start: new Date(Date.parse(original.start) + 300000).toISOString(),
      duration: 600,
      description: "External title",
      project_id: 999,
    };
    const methods: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: unknown, options: RequestInit) => {
        const method = String(options.method);
        methods.push(method);
        assert.equal(options.body, undefined);
        if (method === "PATCH") {
          assert.match(String(url), /\/678\/stop$/);
          return new Response("already stopped", { status: 409 });
        }
        assert.equal(method, "GET");
        assert.match(String(url), /\/me\/time_entries\/678$/);
        return new Response(JSON.stringify(edited));
      },
    );
    await deliver(original.operationId, claimed);
    assert.deepEqual(methods, online ? ["PATCH", "GET"] : ["GET"]);
    assert.equal(
      (await queue(original.operationId).get()).get("status"),
      "synced",
    );
    assert.deepEqual(
      (
        await user
          .collection("timeTrackingResults")
          .doc(original.operationId)
          .get()
      ).get("interval"),
      {
        start: edited.start,
        end: new Date(Date.parse(edited.start) + 600000).toISOString(),
      },
    );
    assert.equal((await book.get()).get("activeTimer"), null);
  });
test("online Toggl stop uses the provider's edited start and duration without writing metadata", async (t) => {
  const { original, claimed } = await seedRemoteStop("toggl");
  const edited = {
    id: 678,
    start: new Date(Date.now() - 120000).toISOString(),
    duration: 120,
    description: "Edited",
    project_id: 999,
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, options: RequestInit) => {
      assert.equal(options.method, "PATCH");
      assert.match(String(url), /\/678\/stop$/);
      assert.equal(options.body, undefined);
      return new Response(JSON.stringify(edited));
    },
  );
  await deliver(original.operationId, claimed);
  const interval = (
    await user.collection("timeTrackingResults").doc(original.operationId).get()
  ).get("interval");
  assert.equal(interval.start, edited.start);
  assert.equal(Date.parse(interval.end) - Date.parse(interval.start), 120000);
});
test("offline Toggl stop sends only its recorded end and reconciles a lost update response", async (t) => {
  const { original } = await seedRemoteStop("toggl", false);
  const editedStart = new Date(
    Date.parse(original.start) + 300000,
  ).toISOString();
  let duration = -1,
    updates = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      if (options.method === "GET")
        return new Response(
          JSON.stringify({
            id: 678,
            start: editedStart,
            duration,
            description: "Edited",
            project_id: 999,
          }),
        );
      assert.equal(options.method, "PUT");
      assert.deepEqual(JSON.parse(String(options.body)), {
        stop: original.end,
      });
      updates++;
      duration = Math.floor(
        (Date.parse(original.end ?? "") - Date.parse(editedStart)) / 1000,
      );
      throw new Error("lost response after committed update");
    },
  );
  await processTimerQueue(uid, original.operationId);
  assert.equal(
    (await queue(original.operationId).get()).get("status"),
    "pending",
  );
  await queue(original.operationId).update({ retryAt: 0 });
  await processTimerQueue(uid, original.operationId);
  assert.equal(updates, 1);
  assert.equal(
    (await queue(original.operationId).get()).get("status"),
    "synced",
  );
  assert.equal(
    (
      await user
        .collection("timeTrackingResults")
        .doc(original.operationId)
        .get()
    ).get("interval.start"),
    editedStart,
  );
});
for (const alreadyStopped of [false, true])
  test(`targeted Threeggle stop recovery works without the configured project (${alreadyStopped ? "completed" : "running"} target)`, async (t) => {
    const { original } = await seedRemoteStop("threeggle");
    await queue(original.operationId).update({
      status: "terminal",
      errorCode: "project_unavailable",
    });
    const remote = {
      ...entry("repair-target"),
      projectId: alreadyStopped ? null : "new-project",
      startTime: Date.parse(original.start) + 300000,
      endTime: alreadyStopped ? Date.parse(original.start) + 900000 : null,
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, options: RequestInit) => {
        const request = decodeTimeTrackingRequest(
          JSON.parse(String(options.body)),
        );
        assert.ok(request);
        if (request.action === "context")
          return json({
            apiVersion: 1,
            ok: true,
            result: {
              serviceId: connection.serviceId,
              accountId: connection.accountId,
              actions: [
                "context",
                "projects",
                "start",
                "stop",
                "create_interval",
                "entry",
                "operation",
              ],
              serverTime: Date.now(),
              current: null,
              readiness: "ready",
              limits: {
                maxIntervalDurationMs: 2678400000,
                maxOverlapReadDocuments: 256,
              },
            },
          });
        if (request.action === "projects")
          return json({ apiVersion: 1, ok: true, result: { projects: [] } });
        if (request.action === "entry")
          return json({ apiVersion: 1, ok: true, result: { entry: remote } });
        assert.equal(request.action, "stop");
        return json({
          apiVersion: 1,
          ok: true,
          requestId: request.requestId,
          result: {
            disposition: alreadyStopped ? "already_stopped" : "stopped",
            entry: { ...remote, endTime: remote.endTime ?? request.endTime },
          },
        });
      },
    );
    const successor = { ...original, operationId: randomUUID() };
    await retryAsNewExport(uid, original.operationId, successor);
    assert.equal(
      (await claim.get()).get("timer.queueId"),
      successor.operationId,
    );
    await processTimerQueue(uid, successor.operationId);
    assert.equal(
      (await queue(original.operationId).get()).get("errorCode"),
      "project_unavailable",
    );
    assert.equal(
      (await queue(original.operationId).get()).get("successorId"),
      successor.operationId,
    );
    assert.equal(
      (await queue(successor.operationId).get()).get("status"),
      "synced",
    );
    assert.equal((await claim.get()).get("state"), "idle");
    const interval = (
      await user
        .collection("timeTrackingResults")
        .doc(successor.operationId)
        .get()
    ).get("interval");
    assert.equal(interval.start, new Date(remote.startTime).toISOString());
    if (alreadyStopped)
      assert.equal(
        Date.parse(interval.end) - Date.parse(interval.start),
        600000,
      );
  });
// Threeggle answering context and projects for a recovery, and recording
// each create_interval it is sent.
function recordIntervals(t: import("node:test").TestContext) {
  const sent: { startTime: number; endTime: number }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      const request = decodeTimeTrackingRequest(
        JSON.parse(String(options.body)),
      );
      assert.ok(request);
      if (request.action === "context")
        return json({
          apiVersion: 1,
          ok: true,
          result: {
            serviceId: "test-service",
            accountId: "test-account",
            actions: ["context", "projects", "start", "stop", "create_interval", "entry", "operation"],
            serverTime: Date.now(),
            current: null,
            readiness: "ready",
            limits: { maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256 },
          },
        });
      if (request.action === "projects")
        return json({
          apiVersion: 1,
          ok: true,
          result: { projects: [{ id: "reading", name: "Reading" }] },
        });
      assert.equal(request.action, "create_interval");
      sent.push({ startTime: request.startTime, endTime: request.endTime });
      return json({
        apiVersion: 1,
        ok: true,
        requestId: request.requestId,
        result: {
          disposition: "created",
          entry: { ...entry(), startTime: request.startTime, endTime: request.endTime },
        },
      });
    },
  );
  return sent;
}
// A device two minutes fast stamped the start and another three minutes
// fast stamped the stop, offline; their offsets ride on the stop's
// acknowledgement, and the queue row keeps the released shape.
const AT_START = -120_000,
  AT_STOP = -180_000;
function skewedStop(now: number) {
  const readFrom = now - 30 * 60_000,
    readTo = now - 10 * 60_000;
  const stop: TimerIntent = {
    ...intent("stop"),
    start: new Date(readFrom - AT_START).toISOString(),
    end: new Date(readTo - AT_STOP).toISOString(),
  };
  return { stop, readFrom, readTo };
}
// A reviewed clear ends the timer, and its start clock goes with it, as a
// device's own stop batch clears both.
test("clearing a reviewed local timer clears its start clock with it", async () => {
  const started = intent();
  const timer: TimerV2 = {
    version: 2,
    timerId: started.timerId,
    operationId: started.operationId,
    connection,
    state: "local",
    start: started.start,
    claimedAt: Date.parse(started.start),
    remote: null,
    queueId: null,
    errorCode: null,
  };
  await book.set({
    title: "Private reading title",
    activeTimer: timer,
    activeTimerClock: { timerId: timer.timerId, startClockOffset: -60_000, installId: randomUUID() },
  });
  await claim.set(claimV2("book", timer));
  const clear: TimerIntent = { ...intent(), action: "clear", timerId: timer.timerId, start: timer.start };
  await clearReviewedTimer(uid, clear);
  const cleared = await book.get();
  assert.equal(cleared.get("activeTimer"), null);
  assert.equal(cleared.get("activeTimerClock"), null);
  assert.equal((await claim.get()).get("state"), "idle");
  readAsReleased(cleared.ref.path, cleared.data() ?? {});
});

test("an offline stop's acknowledged clocks put its exported interval on the server's clock", async (t) => {
  const sent = recordIntervals(t);
  const { stop, readFrom, readTo } = skewedStop(Date.now());
  await storeRow(stop, initialQueue(stop, Date.now()), {
    clockOffset: AT_STOP,
    startClockOffset: AT_START,
  });
  await processTimerQueue(uid, stop.operationId);
  assert.deepEqual(sent, [{ startTime: readFrom, endTime: readTo }]);
  const row = await queue(stop.operationId).get();
  assert.equal(row.get("status"), "synced");
  for (const written of [
    row,
    await user.collection("timerOperations").doc(stop.operationId).get(),
  ]) {
    const data = written.data();
    assert.ok(data);
    readAsReleased(written.ref.path, data);
  }
});
test("a reviewed successor exports its interval verbatim, without the source's clocks", async (t) => {
  const sent = recordIntervals(t);
  const now = Date.now();
  const { stop } = skewedStop(now);
  await storeRow(
    stop,
    { ...initialQueue(stop, now), status: "terminal", errorCode: "rejected" },
    { clockOffset: AT_STOP, startClockOffset: AT_START },
  );
  const reviewedFrom = now - 50 * 60_000,
    reviewedTo = now - 40 * 60_000;
  const reviewed: TimerIntent = {
    ...stop,
    operationId: randomUUID(),
    start: new Date(reviewedFrom).toISOString(),
    end: new Date(reviewedTo).toISOString(),
  };
  await retryAsNewExport(uid, stop.operationId, reviewed);
  const ack = await user.collection("timerOperations").doc(reviewed.operationId).get();
  assert.equal(ack.get("clockOffset"), undefined);
  assert.equal(ack.get("startClockOffset"), undefined);
  await processTimerQueue(uid, reviewed.operationId);
  assert.deepEqual(sent, [
    { startTime: reviewedFrom, endTime: reviewedTo },
  ]);
});
