import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { FirebaseError } from "firebase/app";
import { doc, setDoc, updateDoc, getDoc, deleteDoc, writeBatch, Timestamp, serverTimestamp } from "firebase/firestore";
import {
  claimV2,
  idleV2,
  initialQueue,
  operationAck,
} from "../shared/timeTracking.ts";
import type {
  Connection,
  TimerIntent,
  TimerV2,
} from "../shared/timeTracking.ts";
let env: RulesTestEnvironment;
const uid = "timer-owner";
const connection: Connection = {
  provider: "threeggle",
  revision: "revision-a",
  serviceId: "isolated",
  accountId: "owner",
  projectId: "reading",
};
const start = "2026-09-13T12:00:00.000Z";
const makeIntent = (config: Connection = connection): TimerIntent => ({
  version: 2,
  action: "start",
  operationId: randomUUID(),
  timerId: randomUUID(),
  bookId: "book",
  connection: config,
  start,
  end: null,
  description: "Reading book",
  remote: null,
});
const localTimer = (intent: TimerIntent): TimerV2 => ({
  version: 2,
  timerId: intent.timerId,
  operationId: intent.operationId,
  connection: intent.connection,
  state: "local",
  start: intent.start,
  claimedAt: Date.parse(intent.start),
  remote: null,
  queueId: null,
  errorCode: null,
});
const client = () =>
  env.authenticatedContext(uid, { email_verified: true }).firestore();
async function seed(
  config: Connection = connection,
  active: TimerV2 | null = null,
  // The running timer's activeTimerClock; undefined writes none.
  startClock?: unknown,
) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users", uid), {
      uid,
      email: "timer@example.test",
      timeTracking: config,
    });
    await setDoc(doc(db, "users", uid, "books", "book"), {
      title: "Reading book",
      activeTimer: active,
      currentPage: 20,
      currentPageUpdateId: "session",
      pageCount: 100,
      finished: false,
      pagesRead: 20,
      timeRead: 60,
      ...(startClock === undefined ? {} : { activeTimerClock: startClock }),
    });
    await setDoc(
      doc(db, "users", uid, "timerLifecycle", "current"),
      active
        ? claimV2("book", active)
        : { version: 1, state: "idle", cleared: null },
    );
    await setDoc(doc(db, "configuration", "timeTracking"), {
      threeggleEnabled: true,
    });
  });
}
function startBatch(
  intent: TimerIntent,
  omitAck = false,
  timer: Record<string, unknown> = localTimer(intent),
  // undefined: an older client's start, which writes no activeTimerClock.
  clock?: unknown,
) {
  const db = client(),
    batch = writeBatch(db);
  batch.update(doc(db, "users", uid, "books", "book"), {
    activeTimer: timer,
    ...(clock === undefined ? {} : { activeTimerClock: clock }),
  });
  batch.set(
    doc(db, "users", uid, "timerLifecycle", "current"),
    claimV2("book", timer as TimerV2),
  );
  if (!omitAck)
    batch.set(doc(db, "users", uid, "timerOperations", intent.operationId), {
      ...operationAck(intent, Date.now()),
      intent,
    });
  return batch.commit();
}
function stopBatch(
  timer: TimerV2,
  options: {
    omitQueue?: boolean;
    omitAck?: boolean;
    forgeIntent?: boolean;
    clear?: boolean;
    // On the acknowledgement; undefined: an older client's, without the key.
    clockOffset?: unknown;
    startClockOffset?: unknown;
    // Extra keys on the queue row.
    rowExtra?: Record<string, unknown>;
    // The book's activeTimerClock after the stop; undefined leaves it.
    bookClock?: unknown;
  } = {},
) {
  const intent: TimerIntent = {
    version: 2,
    action: options.clear ? "clear" : "stop",
    operationId: randomUUID(),
    timerId: timer.timerId,
    bookId: "book",
    connection: timer.connection,
    start: timer.start,
    end: options.clear ? null : "2026-09-13T12:30:00.000Z",
    description: "Reading book",
    remote: timer.remote,
  };
  const db = client(),
    batch = writeBatch(db);
  if (timer.remote !== null) {
    const stopping: TimerV2 = {
      ...timer,
      state: "stopping",
      queueId: intent.operationId,
      operationId: intent.operationId,
    };
    batch.update(doc(db, "users", uid, "books", "book"), {
      activeTimer: stopping,
    });
    batch.set(
      doc(db, "users", uid, "timerLifecycle", "current"),
      claimV2("book", stopping),
    );
  } else {
    batch.update(doc(db, "users", uid, "books", "book"), {
      activeTimer: null,
      ...(options.bookClock === undefined
        ? {}
        : { activeTimerClock: options.bookClock }),
    });
    batch.set(
      doc(db, "users", uid, "timerLifecycle", "current"),
      idleV2("book", { ...timer, operationId: intent.operationId }),
    );
  }
  if (!options.omitAck)
    batch.set(doc(db, "users", uid, "timerOperations", intent.operationId), {
      ...operationAck(intent, Date.now()),
      ...("clockOffset" in options ? { clockOffset: options.clockOffset } : {}),
      ...("startClockOffset" in options
        ? { startClockOffset: options.startClockOffset }
        : {}),
      intent,
    });
  if (
    !options.omitQueue &&
    timer.connection.provider !== "none" &&
    !options.clear
  )
  {
    const row: Record<string, unknown> = {
      ...initialQueue(
        options.forgeIntent
          ? { ...intent, description: "forged activity" }
          : intent,
        Date.now(),
      ),
      ...options.rowExtra,
    };
    batch.set(
      doc(db, "users", uid, "timeTrackingQueue", intent.operationId),
      row,
    );
  }
  return { intent, commit: () => batch.commit() };
}
before(async () => {
  env = await initializeTestEnvironment({
    projectId: "book-tracker-timer-v2-test",
    firestore: { rules: await readFile("firestore.rules", "utf8") },
  });
});
after(async () => {
  await env.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
});

// Firestore evaluates at most 1000 expressions per request, and a timer
// batch (book, lifecycle claim, acknowledgement, queue row, plus the
// controls and user reads behind them) runs close to it. A ruleset that
// quietly crosses the line denies real timer operations with an opaque
// error. This measures the headroom: it loads copies of the rules with K
// trivial conjuncts injected into the books update rule, which every timer
// batch evaluates exactly once, and finds the largest K under which each
// heaviest honest batch still passes: a measured Threeggle local start, its
// offline stop with both clocks, and a remote stop. The floor is the budget
// a rules change may not spend without first shrinking the timer path.
const BUDGET_HEADROOM_FLOOR = 4;
const BUDGET_HEADROOM_PROBE_MAX = 40;
type TimerBatches = { localStart: boolean; localStop: boolean; remoteStop: boolean };
async function timerBatchesPassWith(rules: string, projectId: string): Promise<TimerBatches> {
  const outer = env;
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  const passes = async (commit: () => Promise<unknown>): Promise<boolean> => {
    try {
      await commit();
      return true;
    } catch (error) {
      if (error instanceof FirebaseError && error.code === "permission-denied") return false;
      throw error;
    }
  };
  try {
    await seed();
    const intent = makeIntent();
    const clock = { timerId: intent.timerId, startClockOffset: -30_000, installId: randomUUID() };
    const localStart = await passes(() => startBatch(intent, false, localTimer(intent), clock));
    await seed(connection, localTimer(intent), clock);
    const localStop = await passes(
      stopBatch(localTimer(intent), { clockOffset: 60_000, startClockOffset: -30_000, bookClock: null }).commit,
    );
    const remote: TimerV2 = {
      ...localTimer(makeIntent()),
      state: "remote",
      remote: { provider: "threeggle", entryKey: "timer:key" },
    };
    await seed(connection, remote);
    const remoteStop = await passes(stopBatch(remote).commit);
    return { localStart, localStop, remoteStop };
  } finally {
    await env.cleanup();
    env = outer;
  }
}
test("the timer batches keep headroom under the Rules expression budget", async (t) => {
  const source = await readFile("firestore.rules", "utf8");
  const anchor = "                    && validBookTimerTransition(userId, bookId)\n";
  assert.equal(source.split(anchor).length, 2, "books update rule anchor moved");
  const baseline = await timerBatchesPassWith(source, "book-tracker-timer-budget-0");
  assert.deepEqual(baseline, { localStart: true, localStop: true, remoteStop: true });
  const headroom: Record<keyof TimerBatches, number> = { localStart: 0, localStop: 0, remoteStop: 0 };
  for (let k = 1; k <= BUDGET_HEADROOM_PROBE_MAX; k += 1) {
    const padded = source.replace(
      anchor,
      `                    && validBookTimerTransition(userId, bookId)${" && true".repeat(k)}\n`,
    );
    const result = await timerBatchesPassWith(padded, `book-tracker-timer-budget-${k}`);
    for (const batch of ["localStart", "localStop", "remoteStop"] as const) {
      if (result[batch] && headroom[batch] === k - 1) headroom[batch] = k;
    }
    if (!result.localStart && !result.localStop && !result.remoteStop) break;
  }
  t.diagnostic(
    `book-update conjuncts tolerated: local start ${headroom.localStart}, local stop ${headroom.localStop}, remote stop ${headroom.remoteStop} (floor ${BUDGET_HEADROOM_FLOOR})`,
  );
  for (const [batch, value] of Object.entries(headroom)) {
    assert.ok(value >= BUDGET_HEADROOM_FLOOR, `only ${value} conjuncts of headroom left on the ${batch} batch`);
  }
});
test("v2 local start and completed export fit the Rules budgets with immutable acceptance", async () => {
  await seed();
  const intent = makeIntent();
  await assertSucceeds(startBatch(intent));
  const stop = stopBatch(localTimer(intent));
  await assertSucceeds(stop.commit());
  const db = client(),
    ack = doc(db, "users", uid, "timerOperations", stop.intent.operationId),
    queue = doc(db, "users", uid, "timeTrackingQueue", stop.intent.operationId);
  assert.equal((await getDoc(ack)).get("action"), "stop");
  await assertFails(updateDoc(ack, { acceptedAt: 0 }));
  await assertFails(updateDoc(queue, { status: "synced" }));
});
test("remote Threeggle and numeric Toggl stops retain a matching lock and fit the write budget", async () => {
  for (const config of [
    connection,
    {
      provider: "toggl",
      revision: "toggl-revision",
      accountId: "123",
      workspaceId: 1,
      projectId: 2,
    } satisfies Connection,
  ]) {
    const timer: TimerV2 = {
      ...localTimer(makeIntent(config)),
      state: "remote",
      remote:
        config.provider === "threeggle"
          ? { provider: "threeggle", entryKey: "timer:key" }
          : { provider: "toggl", entryId: 23 },
    };
    await seed(config, timer);
    await assertSucceeds(stopBatch(timer).commit());
    assert.equal(
      (
        await getDoc(doc(client(), "users", uid, "timerLifecycle", "current"))
      ).get("timer.state"),
      "stopping",
    );
  }
});
test("each None start, stop and explicit clear has an immutable acknowledgement", async () => {
  const config: Connection = { provider: "none", revision: "none-revision" };
  await seed(config);
  const intent = makeIntent(config);
  await assertSucceeds(startBatch(intent));
  await assertSucceeds(stopBatch(localTimer(intent)).commit());
  const next = makeIntent(config);
  await assertSucceeds(startBatch(next));
  await assertSucceeds(stopBatch(localTimer(next), { clear: true }).commit());
});
// Released clients (66e0232) decode a queue row and a timer with exact key
// lists, so a stop's clocks go on its acknowledgement and a start's beside
// the timer on the book (activeTimerClock), never on either.
test("an offline stop's acknowledgement may carry its clock offsets as integers, never its queue row", async () => {
  for (const clockOffset of [7_200_000, -30_000, undefined]) {
    for (const startClockOffset of [-3_600_000, undefined]) {
      await seed();
      const intent = makeIntent();
      await assertSucceeds(startBatch(intent));
      const options = {
        ...(clockOffset === undefined ? {} : { clockOffset }),
        ...(startClockOffset === undefined ? {} : { startClockOffset }),
      };
      await assertSucceeds(stopBatch(localTimer(intent), options).commit());
    }
  }
  for (const bad of [null, "7200000", 1.5, { offset: 1 }]) {
    for (const key of ["clockOffset", "startClockOffset"]) {
      await seed();
      const intent = makeIntent();
      await assertSucceeds(startBatch(intent));
      await assertFails(
        stopBatch(localTimer(intent), { [key]: bad }).commit(),
      );
    }
  }
  for (const key of ["clockOffset", "startClockOffset"]) {
    await seed();
    const intent = makeIntent();
    await assertSucceeds(startBatch(intent));
    await assertFails(
      stopBatch(localTimer(intent), { rowExtra: { [key]: 60_000 } }).commit(),
    );
  }
  // Only a stop's acknowledgement carries clocks.
  const config: Connection = { provider: "none", revision: "none-revision" };
  await seed(config);
  const intent = makeIntent(config);
  await assertSucceeds(startBatch(intent));
  await assertFails(
    stopBatch(localTimer(intent), { clear: true, clockOffset: 60_000 }).commit(),
  );
  await assertSucceeds(stopBatch(localTimer(intent), { clear: true }).commit());
});
// The web SDK stores -0 as a double, so `is int` refuses it while 0 passes.
// The client never writes -0 (timerClock.ts and validation.ts add 0); this
// pins why it must not.
test("a -0 clock offset is refused as a double, while 0 is taken", async () => {
  for (const key of ["clockOffset", "startClockOffset"]) {
    for (const [value, accepted] of [[-0, false], [0, true]] as const) {
      await seed();
      const intent = makeIntent();
      await assertSucceeds(startBatch(intent));
      const commit = stopBatch(localTimer(intent), { [key]: value }).commit();
      await (accepted ? assertSucceeds(commit) : assertFails(commit));
    }
  }
  for (const [value, accepted] of [[-0, false], [0, true]] as const) {
    await seed();
    const intent = makeIntent();
    const clock = { timerId: intent.timerId, startClockOffset: value, installId: randomUUID() };
    const commit = startBatch(intent, false, localTimer(intent), clock);
    await (accepted ? assertSucceeds(commit) : assertFails(commit));
  }
});
test("a local start keeps its clock beside the timer on the book, and its stop clears it", async () => {
  const install = randomUUID();
  for (const startClockOffset of [7_200_000, -30_000]) {
    await seed();
    const intent = makeIntent();
    const clock = { timerId: intent.timerId, startClockOffset, installId: install };
    await assertSucceeds(startBatch(intent, false, localTimer(intent), clock));
    const book = await getDoc(doc(client(), "users", uid, "books", "book"));
    assert.deepEqual(book.get("activeTimerClock"), clock);
    await assertSucceeds(
      stopBatch(localTimer(intent), {
        clockOffset: 60_000,
        startClockOffset,
        bookClock: null,
      }).commit(),
    );
  }
  // A start without a measurement writes null; an older client none.
  for (const clock of [null, undefined]) {
    await seed();
    const intent = makeIntent();
    await assertSucceeds(startBatch(intent, false, localTimer(intent), clock));
  }
  const intent = makeIntent();
  const good = { timerId: intent.timerId, startClockOffset: 1, installId: install };
  for (const clock of [
    { ...good, timerId: randomUUID() },
    { ...good, startClockOffset: 1.5 },
    { ...good, startClockOffset: "1" },
    { ...good, installId: "device" },
    { ...good, extra: 1 },
    { timerId: good.timerId, startClockOffset: 1 },
  ]) {
    await seed();
    await assertFails(startBatch(intent, false, localTimer(intent), clock));
  }
  await seed();
  await assertSucceeds(startBatch(intent, false, localTimer(intent), good));
  // The timer map stays exactly the released shape.
  for (const extra of [{ startClockOffset: 1 }, { clockOffset: 1 }]) {
    await seed();
    await assertFails(
      startBatch(intent, false, { ...localTimer(intent), ...extra }),
    );
  }
  await seed();
  await assertFails(
    startBatch(intent, false, { ...localTimer(intent), state: "remote" }),
  );
  // A clock is set only with the start it belongs to, never on a running
  // timer afterwards, and never by a book create.
  await seed();
  const running = makeIntent();
  await assertSucceeds(startBatch(running));
  await assertFails(
    updateDoc(doc(client(), "users", uid, "books", "book"), {
      activeTimerClock: { ...good, timerId: running.timerId },
    }),
  );
  const created = {
    title: "Other",
    activeTimer: null,
    currentPage: 0,
    currentPageUpdateId: null,
    lastReadAt: null,
    pageCount: 10,
    finished: false,
    updatedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
  };
  await assertFails(
    setDoc(doc(client(), "users", uid, "books", "other"), {
      ...created,
      activeTimerClock: good,
    }),
  );
  await assertSucceeds(
    setDoc(doc(client(), "users", uid, "books", "other"), created),
  );
});
test("Rules reject missing acknowledgements, missing queue, and a fabricated export body", async () => {
  await seed();
  const intent = makeIntent();
  await assertFails(startBatch(intent, true));
  await assertSucceeds(startBatch(intent));
  await assertFails(stopBatch(localTimer(intent), { omitAck: true }).commit());
  await assertFails(
    stopBatch(localTimer(intent), { omitQueue: true }).commit(),
  );
  await assertFails(
    stopBatch(localTimer(intent), { forgeIntent: true }).commit(),
  );
});
test("disabling rollout rejects local starts but still lets an existing Threeggle timer stop", async () => {
  const intent = makeIntent();
  await seed(connection, localTimer(intent));
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), "configuration", "timeTracking"), {
      threeggleEnabled: false,
    });
  });
  await assertSucceeds(stopBatch(localTimer(intent)).commit());
  await assertFails(startBatch(makeIntent()));
});
test("None and Toggl local starts ignore the controls document; Threeggle's need its kill switch on", async () => {
  const toggl: Connection = {
    provider: "toggl",
    revision: "toggl-revision",
    accountId: "123",
    workspaceId: 1,
    projectId: 2,
  };
  const none: Connection = { provider: "none", revision: "none-revision" };
  // Absent, and the production shape with the retired writer switch, at
  // the v1 value that used to refuse every start.
  for (const controls of [
    null,
    { threeggleEnabled: false, timerWriteVersion: 1 },
    { threeggleEnabled: true, timerWriteVersion: 1 },
  ])
    for (const config of [none, toggl, connection]) {
      await env.clearFirestore();
      await seed(config);
      await env.withSecurityRulesDisabled(async (ctx) => {
        const ref = doc(ctx.firestore(), "configuration", "timeTracking");
        await (controls === null ? deleteDoc(ref) : setDoc(ref, controls));
      });
      const start = startBatch(makeIntent(config));
      if (config.provider !== "threeggle" || controls?.threeggleEnabled)
        await assertSucceeds(start);
      else await assertFails(start);
    }
});
test("stale connection revisions and foreign identities cannot authorize local writes", async () => {
  await seed();
  await assertFails(
    startBatch(makeIntent({ ...connection, revision: "old-revision" })),
  );
  await assertFails(
    startBatch(makeIntent({ ...connection, accountId: "different-account" })),
  );
  const none: Connection = { provider: "none", revision: "old-none" };
  const timer = localTimer(makeIntent(none));
  await seed(connection, timer);
  await assertFails(stopBatch(timer).commit());
});
test("an old client cannot start locally after an explicit destination choice", async () => {
  await seed();
  const db = client(),
    batch = writeBatch(db);
  const timer = { start, operationId: "old-client" };
  batch.update(doc(db, "users", uid, "books", "book"), { activeTimer: timer });
  batch.set(doc(db, "users", uid, "timerLifecycle", "current"), {
    version: 1,
    state: "local",
    bookId: "book",
    ...timer,
  });
  await assertFails(batch.commit());
});
test("an acknowledgement alone and a duplicate operation ID cannot create activity", async () => {
  await seed();
  const intent = makeIntent();
  await assertFails(
    setDoc(doc(client(), "users", uid, "timerOperations", intent.operationId), {
      ...operationAck(intent, Date.now()),
      intent,
    }),
  );
  await assertSucceeds(startBatch(intent));
  await assertFails(startBatch(intent));
});
test("a full legacy queue-row counter no longer blocks a queued stop", async () => {
  await seed();
  const intent = makeIntent();
  await assertSucceeds(startBatch(intent));
  // Nothing updates functionQuotas/timeTrackingQueueRows any more, so a
  // counter left full by the removed hourly layer must not refuse a row.
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(
      doc(context.firestore(), "users", uid, "functionQuotas", "timeTrackingQueueRows"),
      { count: 61, windowStartedAt: Timestamp.now() },
    );
  });
  await assertSucceeds(stopBatch(localTimer(intent)).commit());
});
