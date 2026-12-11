import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  decodeHelloReply,
  decodeShellEvent,
  decodeTimerReply,
  shownTimer,
  timerPayload,
} from "../src/lib/native/protocol.ts";
import { stopAtMs, stopTarget } from "../src/lib/native/stopTarget.ts";
import type { Book } from "../src/lib/interfaces/book.ts";
import type { TimerV2 } from "../shared/timeTracking.ts";

const start = "2026-12-10T08:00:00.000Z";
const startMs = Date.parse(start);

function timerV2(state: TimerV2["state"], timerId = randomUUID()): TimerV2 {
  const remote = state === "local" ? null : { provider: "toggl" as const, entryId: 7 };
  return {
    version: 2,
    timerId,
    operationId: randomUUID(),
    connection: state === "local"
      ? { provider: "none", revision: "r" }
      : { provider: "toggl", revision: "r", accountId: "1", workspaceId: 2, projectId: 3 },
    state,
    start,
    claimedAt: startMs,
    remote: state === "starting" || state === "outcome-unknown" ? null : remote,
    queueId: state === "stopping" ? randomUUID() : null,
    errorCode: null,
  };
}

function book(id: string, activeTimer: Book["activeTimer"]): Book {
  return { id, title: "Dune", currentPage: 120, pageCount: 600, activeTimer } as Book;
}

test("only an active v2 claim whose timer is local, starting or remote is shown", () => {
  for (const state of ["local", "starting", "remote"] as const) {
    const timer = timerV2(state);
    assert.deepEqual(
      shownTimer({ version: 2, state: "active", bookId: "b1", timer }),
      { timerId: timer.timerId, bookId: "b1", startedAtMs: startMs },
      state,
    );
  }
  for (const state of ["stopping", "outcome-unknown"] as const)
    assert.equal(shownTimer({ version: 2, state: "active", bookId: "b1", timer: timerV2(state) }), null, state);
  assert.equal(shownTimer({ version: 2, state: "idle", cleared: null }), null);
  assert.equal(
    shownTimer({ version: 2, state: "idle", cleared: { bookId: "b1", timerId: randomUUID(), operationId: randomUUID() } }),
    null,
  );
  // Missing claim document, and every v1 claim.
  assert.equal(shownTimer(undefined), null);
  assert.equal(shownTimer({ version: 1, state: "idle", cleared: null }), null);
  for (const v1 of [
    { version: 1, state: "local", bookId: "b1", operationId: randomUUID(), start },
    { version: 1, state: "remote", bookId: "b1", entryId: 7, start },
  ])
    assert.equal(shownTimer(v1), null, v1.state);
});

test("a malformed v2 claim crashes instead of hiding the timer", () => {
  assert.throws(() => shownTimer({ version: 2, state: "active", bookId: "b1", timer: { version: 2 } }));
});

test("the timer payload joins the shown timer with its book", () => {
  const timer = timerV2("remote");
  const shown = shownTimer({ version: 2, state: "active", bookId: "b1", timer });
  assert.deepEqual(timerPayload(shown, book("b1", timer)), {
    timerId: timer.timerId,
    bookId: "b1",
    title: "Dune",
    currentPage: 120,
    pageCount: 600,
    startedAtMs: startMs,
  });
  assert.equal(timerPayload(null, book("b1", null)), null);
  assert.equal(timerPayload(shown, null), null);
  assert.throws(() => timerPayload(shown, book("other", null)), /not the timer's book/);
});

test("stop requests are read from the window event and from the hello reply", () => {
  const timerId = randomUUID();
  assert.deepEqual(decodeShellEvent({ v: 1, type: "stop", timerId, atMs: 1234 }), { timerId, atMs: 1234 });
  for (const bad of [
    { v: 2, type: "stop", timerId, atMs: 1234 },
    { v: 1, type: "start", timerId, atMs: 1234 },
    { v: 1, type: "stop", timerId: "not-a-uuid", atMs: 1234 },
    { v: 1, type: "stop", timerId, atMs: 1234.5 },
    { v: 1, type: "stop", timerId, atMs: "1234" },
    null,
  ])
    assert.throws(() => decodeShellEvent(bad), TypeError, JSON.stringify(bad));

  const deviceId = randomUUID();
  assert.deepEqual(
    decodeHelloReply({ deviceId, registeredUid: null, environment: "development", pendingStop: null }),
    { deviceId, registeredUid: null, environment: "development", pendingStop: null },
  );
  assert.deepEqual(
    decodeHelloReply({ deviceId, registeredUid: "uid", environment: "production", pendingStop: { timerId, atMs: 9 } }),
    { deviceId, registeredUid: "uid", environment: "production", pendingStop: { timerId, atMs: 9 } },
  );
  for (const bad of [
    { deviceId: "x", registeredUid: null, environment: "production", pendingStop: null },
    { deviceId, registeredUid: "", environment: "production", pendingStop: null },
    { deviceId, registeredUid: null, environment: "staging", pendingStop: null },
    { deviceId, registeredUid: null, environment: "production", pendingStop: { timerId } },
  ])
    assert.throws(() => decodeHelloReply(bad), TypeError, JSON.stringify(bad));
});

test("the stop time is the tap, clamped to the timer start and to now", () => {
  assert.equal(stopAtMs(1500, 1000, 2000), 1500);
  assert.equal(stopAtMs(500, 1000, 2000), 1000);
  assert.equal(stopAtMs(2500, 1000, 2000), 2000);
});

test("a stop request targets the book whose v2 timer has its id", () => {
  const timer = timerV2("local");
  const books = [
    book("legacy", { start, operationId: randomUUID() }),
    book("other", timerV2("local")),
    book("idle", null),
    book("target", timer),
  ];
  const target = stopTarget(books, { timerId: timer.timerId, atMs: startMs - 60_000 }, startMs + 3_600_000);
  assert.ok(target !== null && target !== "wait");
  assert.equal(target.book.id, "target");
  assert.equal(target.atMs, startMs);
  assert.equal(stopTarget(books, { timerId: randomUUID(), atMs: startMs }, startMs), null);
  // A timer still starting cannot be stopped yet: the request waits.
  const starting = timerV2("starting");
  assert.equal(
    stopTarget([book("starting", starting)], { timerId: starting.timerId, atMs: startMs }, startMs),
    "wait",
  );
});

test("the timer reply names who the shell is registered to", () => {
  assert.deepEqual(decodeTimerReply({ registeredUid: "owner" }), { registeredUid: "owner" });
  assert.deepEqual(decodeTimerReply({ registeredUid: null }), { registeredUid: null });
  for (const bad of [{}, { registeredUid: "" }, { registeredUid: 7 }, null, "owner"]) {
    assert.throws(() => decodeTimerReply(bad), TypeError);
  }
});
