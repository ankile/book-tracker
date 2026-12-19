import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import {
  confirmedSnapshot,
  decodeHelloReply,
  decodeShellEvent,
  decodeTimerReply,
  shownTimer,
  timerPayload,
} from "../src/lib/native/protocol.ts";
import { stopAtMs, stopTarget } from "../src/lib/native/stopTarget.ts";
import type { Book } from "../src/lib/interfaces/book.ts";
import type { TimerV2 } from "../shared/timeTracking.ts";
import { startOnThisDevice } from "../src/lib/firebase/timerClock.ts";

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

function book(id: string, activeTimer: Book["activeTimer"], activeTimerClock: Book["activeTimerClock"] = null): Book {
  return { id, title: "Dune", currentPage: 120, pageCount: 600, activeTimer, activeTimerClock } as Book;
}

// The timer's start as stamped: this device's clock agrees with the stamping one.
const asStamped = (_book: Book, timer: TimerV2) => Date.parse(timer.start);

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
  assert.deepEqual(timerPayload(shown, book("b1", timer), asStamped), {
    timerId: timer.timerId,
    bookId: "b1",
    title: "Dune",
    currentPage: 120,
    pageCount: 600,
    startedAtMs: startMs,
  });
  assert.equal(timerPayload(null, book("b1", null), asStamped), null);
  assert.equal(timerPayload(shown, null, asStamped), null);
  assert.throws(() => timerPayload(shown, book("other", null), asStamped), /not the timer's book/);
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
  const request = { timerId: timer.timerId, atMs: startMs - 60_000 };
  const target = stopTarget(books, request, startMs + 3_600_000, { shown: timer.timerId }, asStamped);
  assert.ok(target !== null && target !== "wait");
  assert.equal(target.book.id, "target");
  assert.equal(target.atMs, startMs);
  // A timer still starting cannot be stopped yet: the request waits.
  const starting = timerV2("starting");
  assert.equal(
    stopTarget(
      [book("starting", starting)],
      { timerId: starting.timerId, atMs: startMs },
      startMs,
      { shown: starting.timerId },
      asStamped,
    ),
    "wait",
  );
});

test("a stop request is dropped only when the confirmed claim shows another timer or none", () => {
  const timer = timerV2("remote");
  const request = { timerId: timer.timerId, atMs: startMs };
  const withTimer = [book("target", timer)];
  // The timer started on another device: the cached books do not have it.
  const stale = [book("target", null)];

  // The confirmed claim says the timer is over, whatever the books say.
  assert.equal(stopTarget(withTimer, request, startMs, { shown: null }, asStamped), null);
  assert.equal(stopTarget(withTimer, request, startMs, { shown: randomUUID() }, asStamped), null);
  assert.equal(stopTarget(stale, request, startMs, { shown: null }, asStamped), null);

  // No book has the timer, and nothing says it is over: wait for the books.
  assert.equal(stopTarget(stale, request, startMs, "pending", asStamped), "wait");
  assert.equal(stopTarget(stale, request, startMs, "offline", asStamped), "wait");
  assert.equal(stopTarget(stale, request, startMs, { shown: timer.timerId }, asStamped), "wait");

  // A book has the timer. Online, the claim is confirmed first, since the
  // book may be cached from before the timer stopped elsewhere; offline the
  // book is all there is.
  assert.equal(stopTarget(withTimer, request, startMs, "pending", asStamped), "wait");
  const offline = stopTarget(withTimer, request, startMs, "offline", asStamped);
  assert.ok(offline !== null && offline !== "wait");
  assert.equal(offline.book.id, "target");
});

test("a lock-screen tap is clamped against the timer's start on the phone's clock", () => {
  // A provider timer started at startMs on the server's clock, and the phone
  // runs 120 s behind: on the phone's clock it started at startMs - 120 s.
  const timer = timerV2("remote");
  const behind = () => startMs - 120_000;
  // The reader taps Stop 40 s in, at startMs - 80 s on the phone's clock.
  const request = { timerId: timer.timerId, atMs: startMs - 80_000 };
  const target = stopTarget([book("target", timer)], request, startMs - 60_000, { shown: timer.timerId }, behind);
  assert.ok(target !== null && target !== "wait");
  assert.equal(target.atMs, startMs - 80_000, "the tap, not the provider's start");
});

test("the Live Activity counts from the timer's start on the phone's clock", () => {
  const timer = timerV2("remote");
  const shown = shownTimer({ version: 2, state: "active", bookId: "b1", timer });
  const seen: string[] = [];
  const behind = (_book: Book, own: TimerV2) => { seen.push(own.timerId); return startMs - 120_000; };
  assert.equal(timerPayload(shown, book("b1", timer), behind)?.startedAtMs, startMs - 120_000);
  assert.deepEqual(seen, [timer.timerId]);
  // Until the book has caught up with the claim, the claim's start as stamped.
  assert.equal(timerPayload(shown, book("b1", null), behind)?.startedAtMs, startMs);
  assert.equal(timerPayload(shown, book("b1", timerV2("remote")), behind)?.startedAtMs, startMs);
  assert.deepEqual(seen, [timer.timerId]);
});

test("a timer's start on this device's clock corrects the stamping device's clock", () => {
  const stored = new Map<string, string>([["timerInstallId", "this-install"]]);
  Object.assign(globalThis, {
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  });
  const local = timerV2("local");
  const now = startMs + 600_000;
  // Stamped on this device, no live measurement: its own clock, as stamped.
  assert.equal(startOnThisDevice(book("b1", local, { timerId: local.timerId, installId: "this-install", startClockOffset: 120_000 }), local, now), startMs);
  // Stamped on another device that ran 120 s behind the server: on the
  // server's clock (this device's, as far as it knows) it started 120 s later.
  assert.equal(startOnThisDevice(book("b1", local, { timerId: local.timerId, installId: "other-install", startClockOffset: 120_000 }), local, now), startMs + 120_000);
  // A provider's start is on the server's clock already.
  assert.equal(startOnThisDevice(book("b1", null), timerV2("remote"), now), startMs);
});

test("a snapshot speaks for the account once the server confirmed it or this device wrote it", () => {
  assert.equal(confirmedSnapshot({ fromCache: false, hasPendingWrites: false }), true);
  assert.equal(confirmedSnapshot({ fromCache: true, hasPendingWrites: true }), true);
  assert.equal(confirmedSnapshot({ fromCache: false, hasPendingWrites: true }), true);
  assert.equal(confirmedSnapshot({ fromCache: true, hasPendingWrites: false }), false);
});

test("the timer reply names who the shell is registered to", () => {
  assert.deepEqual(decodeTimerReply({ registeredUid: "owner" }), { registeredUid: "owner" });
  assert.deepEqual(decodeTimerReply({ registeredUid: null }), { registeredUid: null });
  for (const bad of [{}, { registeredUid: "" }, { registeredUid: 7 }, null, "owner"]) {
    assert.throws(() => decodeTimerReply(bad), TypeError);
  }
});

test("stop events dispatched after pre-Auth hello are buffered until the bridge subscribes", async () => {
  const target = new EventTarget();
  let holds = 0;
  let helloAttempts = 0;
  const shell = {
    postMessage: async () => {
      helloAttempts += 1;
      if (helloAttempts === 1) throw new Error("transient failure");
      return { pendingStop: null };
    },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(target, { webkit: { messageHandlers: { bookTracker: shell } } }),
  });
  const { prefetchNativeHello, sendHelloOnce, subscribeShellEvents } = await import(
    `../src/lib/native/shell.ts?buffer-test=${randomUUID()}`
  );

  // First hello fails: must not stay cached so a retry succeeds.
  const errors: unknown[] = [];
  prefetchNativeHello(() => { holds += 1; }, (err: unknown) => errors.push(err));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.deepEqual(await sendHelloOnce(shell), { pendingStop: null });
  assert.equal(helloAttempts, 2);

  // A lock-screen Stop arrives before bridge.ts mounts.
  const detail = { v: 1, type: "stop", timerId: randomUUID(), atMs: 1234 };
  target.dispatchEvent(new CustomEvent("booktracker-native", { detail }));
  assert.equal(holds, 1, "buffered stop immediately holds launch reload");

  const delivered: unknown[] = [];
  const unsubscribe = subscribeShellEvents((event: Event) => {
    delivered.push((event as CustomEvent).detail);
  });
  assert.deepEqual(delivered, [detail], "bridge receives buffered stop upon subscribing");
  unsubscribe();
});

const bridgeFixture = new URL("./fixtures/native-bridge-mocks.ts", import.meta.url).href;
const bridgeMockedPaths = [
  "/src/lib/firebase/db.ts",
  "/src/lib/firebase/functions.ts",
  "/src/lib/stores/errors.ts",
  "/src/lib/native/stopRequests.ts",
];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "firebase/firestore") return { url: bridgeFixture, shortCircuit: true };
    const resolved = nextResolve(specifier, context);
    if (bridgeMockedPaths.some((path) => resolved.url.endsWith(path))) {
      return { url: bridgeFixture, shortCircuit: true };
    }
    if (
      context.parentURL?.includes("?bridge-run=") &&
      resolved.url.endsWith("/src/lib/native/shell.ts")
    ) {
      return { url: `${resolved.url}${new URL(context.parentURL).search}`, shortCircuit: true };
    }
    return resolved;
  },
});

async function loadBridge(shell: { postMessage(message: unknown): Promise<unknown> }) {
  const tag = `?bridge-run=${randomUUID()}`;
  const bridgeWindow = Object.assign(new EventTarget(), {
    webkit: { messageHandlers: { bookTracker: shell } },
  });
  const bridgeDocument = Object.assign(new EventTarget(), {
    visibilityState: "visible" as "visible" | "hidden",
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: bridgeWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: bridgeDocument });
  const mocks = await import("./fixtures/native-bridge-mocks.ts");
  mocks.resetBridgeMockState();
  const shellMod = await import(`../src/lib/native/shell.ts${tag}`);
  const bridgeMod = await import(`../src/lib/native/bridge.ts${tag}`);
  return { mocks, shellMod, bridgeMod, bridgeWindow, bridgeDocument };
}

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a failed startup hello still subscribes to lock-screen stops and recovers on retry", async (t) => {
  const deviceId = randomUUID();
  let helloCount = 0;
  const posted: unknown[] = [];
  const shell = {
    postMessage: async (message: unknown) => {
      posted.push(message);
      const type = (message as { type?: string }).type;
      if (type === "hello") {
        helloCount += 1;
        if (helloCount === 1) throw new Error("transient handshake error");
        return { deviceId, registeredUid: null, environment: "production", pendingStop: null };
      }
      if (type === "timer") return { registeredUid: null };
      return {};
    },
  };
  const { mocks, bridgeMod, bridgeWindow } = await loadBridge(shell);
  const stop = bridgeMod.startBridge(shell, "reader-1");
  t.after(() => stop());

  await flushMicrotasks();
  assert.equal(mocks.bridgeMockState.errors.length, 1);
  assert.match(mocks.bridgeMockState.errors[0], /transient handshake error/);

  // Even though initial hello failed, lock-screen Stop events must still be delivered.
  const timerId = randomUUID();
  bridgeWindow.dispatchEvent(new CustomEvent("booktracker-native", {
    detail: { v: 1, type: "stop", timerId, atMs: 4321 },
  }));
  assert.deepEqual(mocks.bridgeMockState.stopRequests, [{ timerId, atMs: 4321 }]);

  // A subsequent confirmed claim triggers timer -> ensureRegistered -> retried hello -> register.
  const claimListener = mocks.bridgeMockState.listeners.find((l) => l.path === "users/reader-1/timerLifecycle/current");
  assert.ok(claimListener);
  claimListener.onNext({
    exists: () => false,
    id: "current",
    ref: { path: claimListener.path },
    metadata: { fromCache: false, hasPendingWrites: false },
    data: () => undefined,
  });
  await flushMicrotasks();
  assert.equal(helloCount, 2, "retried hello succeeded");
  assert.deepEqual(mocks.bridgeMockState.registrations, [deviceId]);
  assert.ok(posted.some((m) => (m as { type?: string }).type === "register"));
});

test("a malformed buffered event does not strand a valid stop, skip registration, or leak the listener", async (t) => {
  const deviceId = randomUUID();
  const validTimerId = randomUUID();
  const posted: unknown[] = [];
  const shell = {
    postMessage: async (message: unknown) => {
      posted.push(message);
      if ((message as { type?: string }).type === "hello") {
        return { deviceId, registeredUid: null, environment: "production", pendingStop: null };
      }
      return {};
    },
  };
  const { mocks, shellMod, bridgeMod, bridgeWindow } = await loadBridge(shell);
  shellMod.prefetchNativeHello(() => {}, () => {});
  await flushMicrotasks();

  // Buffer a malformed event followed by a valid Stop before startBridge mounts.
  bridgeWindow.dispatchEvent(new CustomEvent("booktracker-native", {
    detail: { v: 1, type: "stop", timerId: "not-a-uuid", atMs: 1 },
  }));
  bridgeWindow.dispatchEvent(new CustomEvent("booktracker-native", {
    detail: { v: 1, type: "stop", timerId: validTimerId, atMs: 5678 },
  }));

  const stop = bridgeMod.startBridge(shell, "reader-1");
  t.after(() => stop());
  await flushMicrotasks();

  assert.equal(mocks.bridgeMockState.errors.length, 1, "malformed event reported once");
  assert.deepEqual(
    mocks.bridgeMockState.stopRequests,
    [{ timerId: validTimerId, atMs: 5678 }],
    "valid stop after malformed buffered event was drained",
  );
  assert.deepEqual(mocks.bridgeMockState.registrations, [deviceId], "initial registration still ran");
  assert.ok(posted.some((m) => (m as { type?: string }).type === "register"));

  // Stopping the bridge must remove the event listener so later events are not delivered.
  stop();
  bridgeWindow.dispatchEvent(new CustomEvent("booktracker-native", {
    detail: { v: 1, type: "stop", timerId: randomUUID(), atMs: 9999 },
  }));
  assert.equal(mocks.bridgeMockState.stopRequests.length, 1, "stopped bridge no longer delivers events");
});

test("signedOut clears buffered stops and suppresses pre-sign-out pendingStop without resending hello", async (t) => {
  const deviceId = randomUUID();
  const oldStop = { timerId: randomUUID(), atMs: 1111 };
  let helloCount = 0;
  const shell = {
    postMessage: async (message: unknown) => {
      if ((message as { type?: string }).type === "hello") {
        helloCount += 1;
        return {
          deviceId,
          registeredUid: null,
          environment: "production",
          pendingStop: oldStop,
        };
      }
      return {};
    },
  };
  const { mocks, shellMod, bridgeMod, bridgeWindow } = await loadBridge(shell);
  // Pre-Auth hello returns a pre-sign-out pendingStop and a buffered stop arrives.
  shellMod.prefetchNativeHello(() => {}, () => {});
  await flushMicrotasks();
  bridgeWindow.dispatchEvent(new CustomEvent("booktracker-native", {
    detail: { v: 1, type: "stop", timerId: randomUUID(), atMs: 2222 },
  }));

  // Auth resolves as signed out before the next account signs in.
  bridgeMod.signedOut(shell);
  assert.equal(mocks.bridgeMockState.clearedStops, 1);

  const stop = bridgeMod.startBridge(shell, "reader-2");
  t.after(() => stop());
  await flushMicrotasks();

  assert.equal(helloCount, 1, "hello is still sent only once per page load");
  assert.deepEqual(mocks.bridgeMockState.stopRequests, [], "no pre-sign-out pendingStop or buffered event leaked");
});

test("bridge deduplicates identical timer payloads while visible and republishes after returning to foreground", async (t) => {
  const deviceId = randomUUID();
  const timerPosts: unknown[] = [];
  const shell = {
    postMessage: async (message: unknown) => {
      const type = (message as { type?: string }).type;
      if (type === "hello") {
        return { deviceId, registeredUid: "reader-1", environment: "production", pendingStop: null };
      }
      if (type === "timer") {
        timerPosts.push(message);
        return { registeredUid: "reader-1" };
      }
      return {};
    },
  };
  const { mocks, bridgeMod, bridgeDocument } = await loadBridge(shell);
  const stop = bridgeMod.startBridge(shell, "reader-1");
  t.after(() => stop());
  await flushMicrotasks();

  const fireIdleClaim = () => {
    const claimListener = mocks.bridgeMockState.listeners.find((l) => l.path === "users/reader-1/timerLifecycle/current");
    assert.ok(claimListener);
    claimListener.onNext({
      exists: () => false,
      id: "current",
      ref: { path: claimListener.path },
      metadata: { fromCache: false, hasPendingWrites: false },
      data: () => undefined,
    });
  };

  fireIdleClaim();
  fireIdleClaim();
  await flushMicrotasks();
  assert.equal(timerPosts.length, 1, "duplicate identical timer snapshot is suppressed");

  // Going hidden then visible resets deduplication so the shell is re-synced on resume.
  bridgeDocument.visibilityState = "hidden";
  bridgeDocument.dispatchEvent(new Event("visibilitychange"));
  bridgeDocument.visibilityState = "visible";
  bridgeDocument.dispatchEvent(new Event("visibilitychange"));
  fireIdleClaim();
  await flushMicrotasks();
  assert.equal(timerPosts.length, 2, "foreground resume republishes timer state once");
});

test("bridge retries registration on the next identical snapshot after a concurrent startup registration fails", async (t) => {
  const deviceId = randomUUID();
  let registeredUid: string | null = null;
  let rejectFirstRegister!: (error: Error) => void;
  const firstRegisterPending = new Promise<{ data: { secret: string } }>((_resolve, reject) => {
    rejectFirstRegister = reject;
  });
  let registerCalls = 0;
  const shell = {
    postMessage: async (message: unknown) => {
      const msg = message as { type?: string; uid?: string };
      if (msg.type === "hello") {
        return { deviceId, registeredUid, environment: "production", pendingStop: null };
      }
      if (msg.type === "register") {
        registeredUid = msg.uid ?? null;
        return {};
      }
      if (msg.type === "timer") {
        return { registeredUid };
      }
      return {};
    },
  };
  const { mocks, bridgeMod } = await loadBridge(shell);
  mocks.bridgeMockState.registerHandler = (id: string) => {
    registerCalls += 1;
    if (registerCalls === 1) return firstRegisterPending;
    return Promise.resolve({ data: { secret: `secret-${id}` } });
  };
  const stop = bridgeMod.startBridge(shell, "reader-1");
  t.after(() => stop());
  await flushMicrotasks();
  assert.equal(registerCalls, 1, "hello started initial registration");

  const fireIdleClaim = () => {
    const claimListener = mocks.bridgeMockState.listeners.find((l) => l.path === "users/reader-1/timerLifecycle/current");
    assert.ok(claimListener);
    claimListener.onNext({
      exists: () => false,
      id: "current",
      ref: { path: claimListener.path },
      metadata: { fromCache: false, hasPendingWrites: false },
      data: () => undefined,
    });
  };

  // Timer publishes while initial registration is still in flight; reply says unregistered.
  fireIdleClaim();
  await flushMicrotasks();
  assert.equal(registerCalls, 1, "in-flight registration skips concurrent duplicate");

  // Initial registration now fails/times out.
  rejectFirstRegister(new Error("deadline-exceeded"));
  await flushMicrotasks();
  assert.equal(registeredUid, null);

  // Next identical snapshot must NOT be suppressed by deduplication; it must retry registration.
  fireIdleClaim();
  await flushMicrotasks();
  assert.equal(registerCalls, 2, "identical snapshot retried failed registration");
  assert.equal(registeredUid, "reader-1", "device recovered registration");
});
