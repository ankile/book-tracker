// `npm run release` deploys the Firestore rules before the site, so the
// rules at HEAD go live while every device still runs the released bundle
// (master 66e0232), and a device keeps that bundle after the site deploy
// until it navigates. These are that bundle's timer writes, built the way
// its commitLocal (src/lib/firebase/timeTracking.ts at 66e0232) builds
// them, with its own writers (tests/released-66e0232, pinned byte for byte
// by released-client-compat.test.ts), against the rules at HEAD. The
// timer batch is the only client write the rules changed since 66e0232.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { after, before, beforeEach } from "node:test";
import {
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, writeBatch } from "firebase/firestore";
import {
  claimV2,
  idleV2,
  initialQueue,
  operationAck,
  type Connection,
  type TimerIntent,
  type TimerV2,
} from "./released-66e0232/timeTracking.ts";

const uid = "released-reader";
const CONNECTIONS: Connection[] = [
  { provider: "none", revision: "none-revision" },
  { provider: "toggl", revision: "toggl-revision", accountId: "123", workspaceId: 1, projectId: 2 },
  { provider: "threeggle", revision: "threeggle-revision", serviceId: "isolated", accountId: "owner", projectId: "reading" },
];

let env: RulesTestEnvironment;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: "book-tracker-released-client-rules",
    firestore: { rules: await readFile("firestore.rules", "utf8") },
  });
});
after(async () => {
  await env.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
});

const client = () => env.authenticatedContext(uid, { email_verified: true }).firestore();

// Production's controls as the released bundle decodes them (it requires
// both keys).
async function seed(connection: Connection, extra: { activeTimer?: TimerV2; activeTimerClock?: unknown } = {}) {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", uid), { uid, email: "reader@example.test", timeTracking: connection });
    await setDoc(doc(db, "users", uid, "books", "book"), {
      title: "Reading book",
      activeTimer: extra.activeTimer ?? null,
      currentPage: 20,
      currentPageUpdateId: "session",
      pageCount: 100,
      finished: false,
      pagesRead: 20,
      timeRead: 60,
      ...(extra.activeTimerClock === undefined ? {} : { activeTimerClock: extra.activeTimerClock }),
    });
    await setDoc(
      doc(db, "users", uid, "timerLifecycle", "current"),
      extra.activeTimer ? claimV2("book", extra.activeTimer) : { version: 1, state: "idle", cleared: null },
    );
    await setDoc(doc(db, "configuration", "timeTracking"), { threeggleEnabled: true, timerWriteVersion: 2 });
  });
}

// newTimerIntent and stopTimerIntent at 66e0232.
function startIntent(connection: Connection): TimerIntent {
  return {
    version: 2,
    action: "start",
    operationId: randomUUID(),
    timerId: randomUUID(),
    bookId: "book",
    connection,
    start: new Date().toISOString(),
    end: null,
    description: "Reading book",
    remote: null,
  };
}
function endIntent(action: "stop" | "clear", timer: TimerV2): TimerIntent {
  return {
    version: 2,
    action,
    operationId: randomUUID(),
    timerId: timer.timerId,
    bookId: "book",
    connection: timer.connection,
    start: timer.start,
    end: action === "stop" ? new Date().toISOString() : null,
    description: "Reading book",
    remote: timer.remote,
  };
}

// commitLocal at 66e0232, line for line.
function commitLocal(intent: TimerIntent, stopped?: TimerV2): Promise<void> {
  const db = client();
  const book = doc(db, "users", uid, "books", intent.bookId);
  const claim = doc(db, "users", uid, "timerLifecycle", "current");
  const batch = writeBatch(db);
  const now = Date.now();
  if (intent.action === "start") {
    const timer: TimerV2 = {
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
    };
    batch.update(book, { activeTimer: timer });
    batch.set(claim, claimV2(intent.bookId, timer));
  } else {
    assert.ok(stopped, "a stop operation must preserve the timer it stopped");
    if (stopped.remote !== null && intent.action === "stop") {
      const stopping: TimerV2 = {
        ...stopped,
        state: "stopping",
        operationId: intent.operationId,
        queueId: intent.operationId,
        errorCode: null,
      };
      batch.update(book, { activeTimer: stopping });
      batch.set(claim, claimV2(intent.bookId, stopping));
    } else {
      batch.update(book, { activeTimer: null });
      batch.set(claim, idleV2(intent.bookId, { ...stopped, operationId: intent.operationId }));
    }
    if (intent.action === "stop" && intent.connection.provider !== "none")
      batch.set(
        doc(db, "users", uid, "timeTrackingQueue", intent.operationId),
        initialQueue(intent, Date.parse(intent.end ?? intent.start)),
      );
  }
  batch.set(doc(db, "users", uid, "timerOperations", intent.operationId), {
    ...operationAck(intent, now),
    intent,
  });
  return batch.commit();
}

async function activeTimer(): Promise<TimerV2> {
  const timer = (await getDoc(doc(client(), "users", uid, "books", "book"))).get("activeTimer") as TimerV2 | null;
  assert.ok(timer);
  return timer;
}

test("the released client starts, stops and clears a local timer under the rules at HEAD", async () => {
  for (const connection of CONNECTIONS) {
    await seed(connection);
    await assertSucceeds(commitLocal(startIntent(connection)));
    const running = await activeTimer();
    await assertSucceeds(commitLocal(endIntent("stop", running), running));

    await assertSucceeds(commitLocal(startIntent(connection)));
    const again = await activeTimer();
    await assertSucceeds(commitLocal(endIntent("clear", again), again));
  }
});

test("the released client stops a timer the server confirmed remotely under the rules at HEAD", async () => {
  for (const connection of CONNECTIONS.filter((candidate) => candidate.provider !== "none")) {
    const remote: TimerV2 = {
      version: 2,
      timerId: randomUUID(),
      operationId: randomUUID(),
      connection,
      state: "remote",
      start: "2026-12-01T10:00:00.000Z",
      claimedAt: Date.parse("2026-12-01T10:00:00.000Z"),
      remote: connection.provider === "toggl" ? { provider: "toggl", entryId: 23 } : { provider: "threeggle", entryKey: "timer:key" },
      queueId: null,
      errorCode: null,
    };
    await seed(connection, { activeTimer: remote });
    await assertSucceeds(commitLocal(endIntent("stop", remote), remote));
    assert.equal((await activeTimer()).state, "stopping");
  }
});

// A timer started on a device that runs the new bundle, stopped on one
// that still runs the released bundle: the released stop leaves the
// start's clock (activeTimerClock) behind on the book.
test("the released client stops a timer a new client started, leaving its clock behind", async () => {
  for (const connection of CONNECTIONS) {
    const intent = startIntent(connection);
    const running: TimerV2 = {
      version: 2,
      timerId: intent.timerId,
      operationId: intent.operationId,
      connection,
      state: "local",
      start: intent.start,
      claimedAt: Date.parse(intent.start),
      remote: null,
      queueId: null,
      errorCode: null,
    };
    const clock = { timerId: running.timerId, startClockOffset: -120_000, installId: randomUUID() };
    await seed(connection, { activeTimer: running, activeTimerClock: clock });
    await assertSucceeds(commitLocal(endIntent("stop", running), running));
    const book = await getDoc(doc(client(), "users", uid, "books", "book"));
    assert.equal(book.get("activeTimer"), null);
    assert.deepEqual(book.get("activeTimerClock"), clock);
  }
});
