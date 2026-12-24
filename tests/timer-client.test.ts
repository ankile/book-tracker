import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { FirebaseError } from 'firebase/app';
import { get } from 'svelte/store';
import { TIME_TRACKING_ACTIONS } from '../shared/time-tracking-api.ts';
import { initialQueue } from '../shared/timeTracking.ts';
import type { Connection, TimerIntent, TimerStartClock } from '../shared/timeTracking.ts';
import { launchReport } from '../src/lib/launch-timing.ts';

// The real client timer modules (timerStart, timerWarmup, timeTracking,
// timer-recovery) run against the fixture's callables and server documents.
const fixture = new URL('./fixtures/timer-client-mocks.ts', import.meta.url).href;
const mocked = [
  '/src/lib/firebase/functions.ts',
  '/src/lib/firebase/auth.ts',
  '/src/lib/firebase/db.ts',
  '/src/lib/firebase/timerOutbox.ts',
];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'firebase/firestore') return { url: fixture, shortCircuit: true };
    const resolved = nextResolve(specifier, context);
    if (mocked.some((path) => resolved.url.endsWith(path))) return { url: fixture, shortCircuit: true };
    return resolved;
  },
});

class Target extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
}
const windowTarget = Object.assign(new EventTarget(), {
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
});
const documentTarget = new Target();
Object.defineProperty(globalThis, 'window', { value: windowTarget, configurable: true });
Object.defineProperty(globalThis, 'document', { value: documentTarget, configurable: true });
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
// installId() keeps this install's id in localStorage; timer-recovery keeps
// its last idle sweep timestamp per uid in sessionStorage.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  },
});
const sessionStored = new Map<string, string>();
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => sessionStored.get(key) ?? null,
    setItem: (key: string, value: string) => void sessionStored.set(key, value),
    removeItem: (key: string) => void sessionStored.delete(key),
    clear: () => sessionStored.clear(),
  },
});

const mocks = await import(fixture);
const { state, reset, userStore, booksStore } = mocks;
const { startTimerV2 } = await import('../src/lib/firebase/timerStart.ts');
const { warmTimerCallables, forgetTimerContext, CONTEXT_FRESH_MS, WARMUP_WAIT_MS } = await import('../src/lib/firebase/timerWarmup.ts');
const { reconcileTimerOutbox, pendingOperation, legacyAcknowledgeable, submitTimerOperation, waitForTimerStop, RECEIPT_TIMEOUT_MS, START_REPLAY_MS, REFUSAL_RECENT_MS } = await import('../src/lib/firebase/timeTracking.ts');
const { clockProbe, rememberClockSample, knownClockOffset, forgetClockOffset, installId, serverNow, CLOCK_JUMP_MS } = await import('../src/lib/firebase/timerClock.ts');
const { startTimerRecovery, recoveryNeeded, SWEEP_MIN_INTERVAL_MS } = await import('../src/lib/timer-recovery.ts');
// This install's id for the whole suite: a timer a test starts here is
// stopped "on this device" only while every test sees the same id.
const suiteInstall = installId();
const { errors, clearErrors } = await import('../src/lib/stores/errors.ts');

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const threeggle: Connection = {
  provider: 'threeggle', revision: 'rev-1', serviceId: 'svc', accountId: 'acct', projectId: 'proj',
};
const toggl: Connection = {
  provider: 'toggl', revision: 'legacy', accountId: 'legacy', workspaceId: 1, projectId: 2,
};
const entry = (key: string, description: string) => ({
  key, version: `${key}-v1`, description, projectId: null, startTime: 1_700_000_000_000, endTime: null,
});
type Entry = ReturnType<typeof entry>;
const contextAnswer = (current: Entry | null) => ({
  context: {
    serviceId: 'svc', accountId: 'acct', actions: [...TIME_TRACKING_ACTIONS], serverTime: 1_700_000_000_000,
    current, readiness: 'ready', limits: { maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256 },
  },
  projects: [],
});
type AcceptData = { intent: { operationId: string }; expectedRunning: unknown };
// An accept the server took: its acknowledgement, and Threeggle's receipt.
function serverAccepts(receipt: (operationId: string) => unknown) {
  state.handlers.set('accept', (data: unknown) => {
    const { intent } = data as AcceptData & { intent: Record<string, unknown> };
    if ((data as { warmup?: true }).warmup) return { warm: true };
    state.docs.set(`users/reader/timerOperations/${intent.operationId}`, { intent });
    const response = receipt(intent.operationId as string);
    if (response !== undefined) state.docs.set(`users/reader/timeTrackingResults/${intent.operationId}`, { response });
    return { accepted: true, operationId: intent.operationId };
  });
}
const runningChanged = (current: Entry | null) => (requestId: string) => ({
  apiVersion: 1, ok: false, requestId,
  error: { code: 'running_changed', message: 'The running activity changed.', details: { current } },
});
const started = (requestId: string) => ({
  apiVersion: 1, ok: true, requestId,
  result: { disposition: 'started', entry: entry('reading', 'Reading'), previousEntry: null },
});
const accepts = () => state.calls.filter((call: { name: string; data: unknown }) =>
  call.name === 'accept' && !(call.data as { warmup?: true }).warmup) as { data: AcceptData }[];
const callsNamed = (name: string) => state.calls.filter((call: { name: string }) => call.name === name);

function start(connection: Connection, answers: boolean[] = []) {
  const prompts: string[] = [];
  const done = startTimerV2({
    uid: 'reader', bookId: 'book-1', title: 'Dune', connection,
    confirmSwitch: (description: string) => {
      prompts.push(description);
      const answer = answers.shift();
      if (answer === undefined) throw new Error('Unexpected switch prompt.');
      return answer;
    },
    starting: () => {},
  });
  return { prompts, done };
}

test.beforeEach(() => {
  reset();
  sessionStored.clear();
  forgetTimerContext();
  forgetClockOffset();
  clearErrors();
});

test('a start sent during the accept warm-up waits for it instead of booting a second instance', async () => {
  const warm = deferred<unknown>();
  state.handlers.set('accept', (data: unknown) =>
    (data as { warmup?: true }).warmup ? warm.promise : { accepted: true });
  // Far from every earlier warm-up, so this one fires.
  warmTimerCallables(false, Date.now() + 3_600_000);
  const { done } = start(toggl);
  await settle();
  assert.equal(callsNamed('accept').length, 1, 'only the warm-up is in flight');
  warm.resolve({ warm: true });
  await done;
  await settle();
  assert.equal(accepts().length, 1, 'the real accept follows the settled warm-up');
});

test('a fresh prefetched context answers the tap without a second context call', async () => {
  const context = deferred<unknown>();
  state.handlers.set('context', () => context.promise);
  serverAccepts(started);
  warmTimerCallables(true);
  const { done, prompts } = start(threeggle);
  await settle();
  assert.equal(accepts().length, 0, 'the tap waits for the in-flight prefetch');
  context.resolve(contextAnswer(null));
  await done;
  assert.equal(callsNamed('context').length, 1);
  assert.deepEqual(prompts, []);
  assert.equal(accepts()[0].data.expectedRunning, null);
});

test('a snapshot older than the freshness bound is fetched again on the tap', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts(started);
  warmTimerCallables(true, Date.now() - CONTEXT_FRESH_MS - 1);
  await start(threeggle).done;
  assert.equal(callsNamed('context').length, 2);
});

test('a running activity asks before switching and sends what the reader confirmed', async () => {
  state.handlers.set('context', () => contextAnswer(entry('work', 'Deep work')));
  serverAccepts(started);
  const { done, prompts } = start(threeggle, [true]);
  await done;
  assert.deepEqual(prompts, ['Deep work']);
  assert.deepEqual(accepts().map((call) => call.data.expectedRunning), [{ key: 'work', version: 'work-v1' }]);

  reset();
  state.handlers.set('context', () => contextAnswer(entry('work', 'Deep work')));
  await start(threeggle, [false]).done;
  assert.equal(accepts().length, 0, 'declining starts nothing');
});

test('a stale snapshot that missed a running activity re-prompts with what Threeggle reports', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  let refusals = 1;
  serverAccepts((id) => (refusals-- > 0 ? runningChanged(entry('work', 'Deep work'))(id) : started(id)));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  warmTimerCallables(true);
  const { done, prompts } = start(threeggle, [true]);
  await done;
  assert.deepEqual(prompts, ['Deep work'], 'the refusal asks before switching');
  const sent = accepts();
  assert.deepEqual(sent.map((call) => call.data.expectedRunning), [null, { key: 'work', version: 'work-v1' }]);
  assert.deepEqual(callsNamed('acknowledge').map((call: { data: unknown }) => call.data),
    [{ operationId: sent[0].data.intent.operationId, remoteChecked: true }],
    'the refused start leaves no recovery row');
});

test('declining the re-prompt after a refused start starts nothing more', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts(runningChanged(entry('work', 'Deep work')));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  await start(threeggle, [false]).done;
  assert.equal(accepts().length, 1);
});

test('a snapshot showing an activity that has since stopped starts without asking again', async () => {
  state.handlers.set('context', () => contextAnswer(entry('work', 'Deep work')));
  let refusals = 1;
  serverAccepts((id) => (refusals-- > 0 ? runningChanged(null)(id) : started(id)));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  const { done, prompts } = start(threeggle, [true]);
  await done;
  assert.deepEqual(prompts, ['Deep work']);
  assert.deepEqual(accepts().map((call) => call.data.expectedRunning), [{ key: 'work', version: 'work-v1' }, null]);
});

for (const code of ['functions/unavailable', 'functions/deadline-exceeded', 'functions/internal', 'functions/resource-exhausted']) {
  test(`an unreachable Threeggle context (${code}) starts a local timer like an offline tap`, async () => {
    state.handlers.set('context', () => { throw new FirebaseError(code, 'Threeggle is down.'); });
    await start(threeggle).done;
    assert.equal(accepts().length, 0);
    assert.equal(state.batches.length, 1, 'the durable local start was written');
    const timer = (state.batches[0] as [string, string, { activeTimer?: { state: string } }][])
      .find(([op, path]) => op === 'update' && path === 'users/reader/books/book-1')?.[2].activeTimer;
    assert.equal(timer?.state, 'local');
    assert.match(get(errors)[0].message, /could not be reached/);
  });
}

test('a context refusal that is not about reachability still fails the start', async () => {
  state.handlers.set('context', () => {
    throw new FirebaseError('functions/failed-precondition', 'Repair your Threeggle credential in settings.');
  });
  await assert.rejects(start(threeggle).done, /Repair your Threeggle credential/);
  assert.equal(state.batches.length, 0);
});

test('recovery is needed for saved operations, a connection, or a version 2 timer only', () => {
  assert.equal(recoveryNeeded(0, null, []), false);
  assert.equal(recoveryNeeded(0, {}, [{ activeTimer: null }]), false);
  assert.equal(recoveryNeeded(1, null, []), true);
  assert.equal(recoveryNeeded(0, { toggl: { workspaceId: 1, projectId: 2 } }, []), true);
  assert.equal(recoveryNeeded(0, { timeTracking: threeggle }, []), true);
  const v2 = {
    version: 2, timerId: 't', operationId: 'o', connection: { provider: 'none', revision: 'legacy' }, state: 'local',
    start: '2026-12-10T08:00:00.000Z', claimedAt: 0, remote: null, queueId: null, errorCode: null,
  } as const;
  assert.equal(recoveryNeeded(0, null, [{ activeTimer: v2 }]), true);
});

// Recovery holds a five-minute interval; stop it even when an assertion
// fails, or the test process never exits.
async function recovering(check: () => Promise<void>): Promise<void> {
  const stop = startTimerRecovery('reader');
  try {
    await check();
  } finally {
    stop();
    documentTarget.visibilityState = 'visible';
  }
}

test('recovery skips an unconnected reader with nothing saved and runs for a connected one', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  userStore.set(null);
  booksStore.set([]);
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 0);

  userStore.set({ timeTracking: threeggle });
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 1);
});

test('recovery waits while hidden and runs when the app returns to the foreground', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  documentTarget.visibilityState = 'hidden';
  await recovering(async () => {
    await settle();
    assert.equal(callsNamed('sweep').length, 0, 'a hidden tab does not sweep');
    documentTarget.visibilityState = 'visible';
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    await settle();
    assert.equal(callsNamed('sweep').length, 1, 'returning to the foreground recovers at once');

    // Rapid foreground resumes within the throttle window skip idle sweeps,
    // while an online reconnect still sweeps immediately.
    documentTarget.visibilityState = 'hidden';
    documentTarget.visibilityState = 'visible';
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    await settle();
    assert.equal(callsNamed('sweep').length, 1, 'idle resume inside the throttle window skips duplicate sweep');

    windowTarget.dispatchEvent(new Event('online'));
    await settle();
    assert.equal(callsNamed('sweep').length, 2, 'online reconnect forces a sweep immediately');
  });
});

test('recovery skips duplicate idle sweeps across page reloads within the session throttle window', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);

  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 1, 'initial launch in session sweeps once');

  // Hard navigation / reload within SWEEP_MIN_INTERVAL_MS skips an idle sweep.
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 1, 'reload inside throttle window skips redundant sweep');

  // An expired timestamp in sessionStorage sweeps again on reload.
  sessionStored.set('book-tracker:timer-sweep:reader', String(Date.now() - SWEEP_MIN_INTERVAL_MS - 1_000));
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 2, 'reload after throttle window sweeps again');

  // A future-dated timestamp (clock jump backward) is ignored and sweeps.
  sessionStored.set('book-tracker:timer-sweep:reader', String(Date.now() + 60_000));
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 3, 'future timestamp does not suppress sweeping');
});

for (const last of ['profile', 'books'] as const) {
  test(`recovery starts once the profile and books first load (${last} last)`, async () => {
    state.handlers.set('sweep', () => ({ processed: 0 }));
    userStore.set(undefined);
    booksStore.set(undefined);
    await recovering(async () => {
      await settle();
      assert.equal(callsNamed('sweep').length, 0, 'nothing is known yet');
      if (last === 'profile') {
        booksStore.set([]);
        userStore.set({ timeTracking: threeggle });
      } else {
        userStore.set({ timeTracking: threeggle });
        booksStore.set([]);
      }
      await settle();
      assert.equal(callsNamed('sweep').length, 1);
    });
  });
}

// --- Prefetched context ---------------------------------------------------

test('a prefetch that fails in flight is asked once more on the tap, which still prompts', async () => {
  const prefetch = deferred<unknown>();
  let contexts = 0;
  state.handlers.set('context', () => (contexts++ === 0 ? prefetch.promise : contextAnswer(entry('work', 'Deep work'))));
  serverAccepts(started);
  warmTimerCallables(true);
  const { done, prompts } = start(threeggle, [true]);
  await settle();
  // iOS dropped the socket the visibilitychange prefetch went out on.
  prefetch.reject(new FirebaseError('functions/internal', 'internal'));
  await done;
  assert.equal(callsNamed('context').length, 2, 'one fresh context call on the tap');
  assert.deepEqual(prompts, ['Deep work'], 'the reader is asked before switching');
  assert.deepEqual(accepts().map((call) => call.data.expectedRunning), [{ key: 'work', version: 'work-v1' }]);
  assert.equal(state.batches.length, 0, 'no local timer');
});

test('an unreachable prefetch is fetched again on the next warm', async () => {
  state.handlers.set('context', () => { throw new FirebaseError('functions/internal', 'internal'); });
  warmTimerCallables(true);
  await settle();
  warmTimerCallables(true);
  await settle();
  assert.equal(callsNamed('context').length, 2);
});

test('a refused prefetch is held for the window, though a tap asks again', async () => {
  // A Threeggle credential that needs repair: a list that keeps regaining
  // focus must not ask the server on every visibilitychange.
  state.handlers.set('context', () => { throw new FirebaseError('functions/failed-precondition', 'Repair your Threeggle credential in settings.'); });
  const now = Date.now();
  warmTimerCallables(true, now);
  await settle();
  warmTimerCallables(true, now + 1_000);
  await settle();
  assert.equal(callsNamed('context').length, 1, 'no second prefetch inside the window');
  warmTimerCallables(true, now + CONTEXT_FRESH_MS);
  await settle();
  assert.equal(callsNamed('context').length, 2, 'the window ending sends a new one');
  await assert.rejects(start(threeggle).done, /Repair your Threeggle credential/);
  assert.equal(callsNamed('context').length, 3, 'the tap asked the server itself');
});

test('one prefetched snapshot answers one start only', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts(started);
  warmTimerCallables(true);
  await start(threeggle).done;
  await start(threeggle).done;
  assert.equal(callsNamed('context').length, 2, 'the second tap asks Threeggle again');
});

test('an offline Threeggle tap starts a local timer without asking the server', async () => {
  Object.defineProperty(globalThis.navigator, 'onLine', { value: false, configurable: true });
  try {
    await start(threeggle).done;
  } finally {
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
  }
  assert.equal(state.calls.length, 0);
  assert.equal(state.batches.length, 1);
});

// --- Refusals and receipts ------------------------------------------------

test('a refusal of an idle start that expected nothing running fails instead of looping', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  let refusals = 1;
  serverAccepts((id) => (refusals-- > 0 ? runningChanged(null)(id) : started(id)));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  await assert.rejects(start(threeggle).done, /refused a start that matched its idle state/);
  assert.equal(accepts().length, 1);
});

test('a refusal for another reason is not taken for a switch', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts((requestId) => ({
    apiVersion: 1, ok: false, requestId,
    error: { code: 'project_not_found', message: 'The project is gone.' },
  }));
  const { done, prompts } = start(threeggle);
  await done;
  assert.deepEqual(prompts, []);
  assert.equal(callsNamed('acknowledge').length, 0, 'the row stays for recovery');
  assert.equal(accepts().length, 1);
});

test('a start whose delivery is pending reads no receipt', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  state.handlers.set('accept', () => { throw new FirebaseError('functions/deadline-exceeded', 'deadline'); });
  await start(threeggle).done;
  assert.equal(state.reads.filter((path: string) => path.includes('timeTrackingResults')).length, 0);
  assert.equal(state.outbox.size, 1, 'the start stays saved for replay');
});

test('a receipt that cannot be read leaves a started timer without an error', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts(started);
  const serve = state.handlers.get('accept')!;
  state.handlers.set('accept', (data: unknown) => {
    state.readOverrides.set(`users/reader/timeTrackingResults/${(data as AcceptData).intent.operationId}`,
      () => Promise.reject(new FirebaseError('unavailable', 'offline')));
    return serve(data);
  });
  await start(threeggle).done;
  assert.ok(state.reads.some((path: string) => path.includes('timeTrackingResults')), 'the receipt was read');
  assert.deepEqual(get(errors), []);
});

test('a receipt read that hangs is given up after its deadline', async (t) => {
  state.handlers.set('context', () => contextAnswer(null));
  serverAccepts(started);
  const serve = state.handlers.get('accept')!;
  state.handlers.set('accept', (data: unknown) => {
    state.readOverrides.set(`users/reader/timeTrackingResults/${(data as AcceptData).intent.operationId}`,
      () => new Promise<never>(() => {}));
    return serve(data);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The accept warm-up cap is a timer too; nothing is warming, so it races a
  // settled promise and is cleared.
  let finished = false;
  const { done } = start(threeggle);
  void done.then(() => (finished = true));
  await settle();
  assert.equal(finished, false, 'the receipt read is in flight');
  t.mock.timers.tick(RECEIPT_TIMEOUT_MS);
  await settle();
  assert.equal(finished, true);
  assert.deepEqual(get(errors), []);
});

// --- Warm-up wait ---------------------------------------------------------

test('a hung accept warm-up holds a real accept for a bounded wait only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warm = deferred<unknown>();
  // Settled at the end, so later tests do not wait on this warm-up.
  t.after(() => warm.resolve({ warm: true }));
  state.handlers.set('accept', (data: unknown) =>
    (data as { warmup?: true }).warmup ? warm.promise : { accepted: true });
  warmTimerCallables(false, Date.now() + 7_200_000);
  const { done } = start(toggl);
  await settle();
  assert.equal(accepts().length, 0, 'the accept waits for the warm-up');
  t.mock.timers.tick(WARMUP_WAIT_MS);
  await done;
  await settle();
  assert.equal(accepts().length, 1, 'and is sent once the wait runs out');
});

test('a warm-up answered with a malformed clock still settles the wait, and shows its error in the app', async (t) => {
  // A malformed clock is a server bug the owner should see: it goes to the
  // error banner (addError). The process listeners are swapped out so an
  // unhandled rejection is counted here rather than failing the run
  // somewhere else.
  const runner = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const unhandled: unknown[] = [];
  process.on('unhandledRejection', (reason) => unhandled.push(reason));
  t.after(() => {
    process.removeAllListeners('unhandledRejection');
    for (const listener of runner) process.on('unhandledRejection', listener);
  });
  state.handlers.set('accept', (data: unknown) =>
    (data as { warmup?: true }).warmup
      ? { warm: true, clock: { receivedAt: 6, repliedAt: 5 } }
      : { accepted: true });
  warmTimerCallables(false, Date.now() + 10_800_000);
  await settle();
  await start(toggl).done;
  await settle();
  assert.equal(accepts().length, 1, 'the accept after the bad warm-up was sent');
  assert.equal(knownClockOffset(), null, 'the malformed sample was not kept');
  assert.deepEqual(get(errors).map((error: { message: string }) => error.message),
    ['The timer server sent an invalid clock reply: TypeError: Invalid server clock.']);
  assert.deepEqual(unhandled, [], 'nothing reaches the global rejection handlers');
});

// --- Replay ---------------------------------------------------------------

function savedIntent(action: 'start' | 'stop', startedAt: number): TimerIntent {
  return {
    version: 2, action, operationId: crypto.randomUUID(), timerId: crypto.randomUUID(), bookId: 'book-1',
    connection: threeggle, start: new Date(startedAt).toISOString(),
    end: action === 'stop' ? new Date(startedAt + 60_000).toISOString() : null,
    description: 'Dune', remote: action === 'stop' ? { provider: 'threeggle', entryKey: 'reading' } : null,
  };
}

test('replay sends a fresh start and every stop, and moves a stale start to recovery', async () => {
  serverAccepts(() => undefined);
  const old = Date.now() - START_REPLAY_MS - 1_000;
  const stale = savedIntent('start', old);
  const fresh = savedIntent('start', Date.now() - 30_000);
  const stop = savedIntent('stop', old - 6 * 3_600_000);
  for (const intent of [stale, fresh, stop]) state.outbox.set(intent.operationId, pendingOperation('reader', intent, 'accept'));
  await reconcileTimerOutbox('reader');
  assert.deepEqual(accepts().map((call) => call.data.intent.operationId).sort(), [fresh.operationId, stop.operationId].sort());
  assert.deepEqual([...state.outbox.keys()], [stale.operationId], 'the sent rows were accepted');
  const row = state.outbox.get(stale.operationId) as { state: string; errorCode: string };
  assert.deepEqual([row.state, row.errorCode], ['recovery', 'stale_start']);
  assert.match(get(errors)[0].message, /“Dune” was not started/);
});

test('a stale local start still replays: it starts nothing remotely', async () => {
  const intent = { ...savedIntent('start', Date.now() - 6 * 3_600_000), connection: { provider: 'none', revision: 'legacy' } } as TimerIntent;
  state.outbox.set(intent.operationId, pendingOperation('reader', intent, 'batch'));
  await reconcileTimerOutbox('reader');
  assert.equal(state.batches.length, 1);
});

// --- Refusals found by recovery -------------------------------------------

function refusedRow(intent: TimerIntent, current: Entry | null, resolution: string | null = null) {
  state.docs.set(`users/reader/timeTrackingQueue/${intent.operationId}`, {
    ...initialQueue(intent, Date.now()), status: 'terminal', errorCode: 'running_changed', resolution,
  });
  state.docs.set(`users/reader/timeTrackingResults/${intent.operationId}`, { response: runningChanged(current)(intent.operationId) });
}

test('recovery reports a refused start the tap never saw, and settles it', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  const missed = savedIntent('start', Date.now());
  const settled = savedIntent('start', Date.now());
  refusedRow(missed, entry('work', 'Deep work'));
  refusedRow(settled, entry('work', 'Deep work'), 'remote_outcome_checked');
  await recovering(settle);
  assert.deepEqual(callsNamed('acknowledge').map((call: { data: unknown }) => call.data),
    [{ operationId: missed.operationId, remoteChecked: true }]);
  assert.deepEqual(get(errors).map((error: { message: string }) => error.message),
    ['Threeggle was tracking “Deep work”, so reading “Dune” did not start. Start it again to switch.']);
  assert.equal(accepts().length, 0, 'nothing is started from the background');
});

test('recovery leaves a refused start whose receipt cannot be read for the next pass', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  const missed = savedIntent('start', Date.now());
  refusedRow(missed, entry('work', 'Deep work'));
  state.readOverrides.set(`users/reader/timeTrackingResults/${missed.operationId}`,
    () => Promise.reject(new FirebaseError('unavailable', 'offline')));
  await recovering(settle);
  assert.equal(callsNamed('acknowledge').length, 0);
  assert.deepEqual(get(errors), []);
});

test('recovery leaves alone rows that are not a terminal start refused as running_changed', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  const otherCode = savedIntent('start', Date.now());
  refusedRow(otherCode, entry('work', 'Deep work'));
  state.docs.set(`users/reader/timeTrackingQueue/${otherCode.operationId}`, {
    ...initialQueue(otherCode, Date.now()), status: 'terminal', errorCode: 'rate_limited', resolution: null,
  });
  const stop = savedIntent('stop', Date.now() - 60_000);
  refusedRow(stop, entry('work', 'Deep work'));
  const pending = savedIntent('start', Date.now());
  refusedRow(pending, entry('work', 'Deep work'));
  state.docs.set(`users/reader/timeTrackingQueue/${pending.operationId}`, {
    ...initialQueue(pending, Date.now()), status: 'pending', errorCode: 'running_changed', resolution: null,
  });
  await recovering(settle);
  assert.equal(callsNamed('acknowledge').length, 0);
  assert.deepEqual(get(errors), []);
});

test('recovery does not report a refusal the tap that sent it is still handling', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  state.handlers.set('context', () => contextAnswer(null));
  let sent = 0;
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as { intent: TimerIntent };
    sent += 1;
    if (sent === 1) refusedRow(intent, entry('work', 'Deep work'));
    else state.docs.set(`users/reader/timeTrackingResults/${intent.operationId}`, { response: started(intent.operationId) });
    return { accepted: true, operationId: intent.operationId };
  });
  // The tap's own acknowledge is slow; a recovery pass runs meanwhile.
  const acknowledged = deferred<unknown>();
  state.handlers.set('acknowledge', () => acknowledged.promise);
  const { prompts, done } = start(threeggle, [true]);
  await settle();
  assert.equal(callsNamed('acknowledge').length, 1, 'the tap is acknowledging its refusal');
  await recovering(settle);
  assert.equal(callsNamed('acknowledge').length, 1, 'recovery leaves the row to the tap');
  acknowledged.resolve({ accepted: true });
  await done;
  assert.deepEqual(prompts, ['Deep work']);
  assert.equal(accepts().length, 2);
  assert.deepEqual(get(errors), []);
});

test('recovery does not report a refusal while the tap is still delivering it', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  state.handlers.set('context', () => contextAnswer(null));
  // The server has refused and recorded the start, but its answer to the
  // tap is still on the way.
  const answered = deferred<unknown>();
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as { intent: TimerIntent };
    refusedRow(intent, entry('work', 'Deep work'));
    return answered.promise.then(() => ({ accepted: true, operationId: intent.operationId }));
  });
  const { prompts, done } = start(threeggle, [false]);
  await settle();
  await recovering(settle);
  assert.equal(callsNamed('acknowledge').length, 0, 'recovery leaves the row to the tap');
  // The tap then reads the refusal itself, settles it and asks to switch.
  answered.resolve(undefined);
  await done;
  assert.equal(callsNamed('acknowledge').length, 1);
  assert.deepEqual(prompts, ['Deep work']);
  assert.deepEqual(get(errors), []);
});

test('a pass that listed the tap\'s refusal before the tap settled it still leaves it alone', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  state.handlers.set('context', () => contextAnswer(null));
  // An older missed refusal comes first in the list; its receipt read is slow.
  const older = savedIntent('start', Date.now() - 60_000);
  refusedRow(older, entry('work', 'Deep work'));
  const slowRead = deferred<never>();
  state.readOverrides.set(`users/reader/timeTrackingResults/${older.operationId}`, () => slowRead.promise);
  // The tap's start is refused while the pass is listing.
  const answered = deferred<unknown>();
  let sent = 0;
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as { intent: TimerIntent };
    sent += 1;
    if (sent > 1) {
      state.docs.set(`users/reader/timeTrackingResults/${intent.operationId}`, { response: started(intent.operationId) });
      return { accepted: true, operationId: intent.operationId };
    }
    refusedRow(intent, entry('work', 'Deep work'));
    return answered.promise.then(() => ({ accepted: true, operationId: intent.operationId }));
  });
  const { prompts, done } = start(threeggle, [true]);
  await settle();
  const stop = startTimerRecovery('reader');
  await settle();
  // The pass has listed both rows and waits on the older receipt. The tap
  // now settles its refusal, switches, and moves on.
  answered.resolve(undefined);
  await done;
  assert.deepEqual(prompts, ['Deep work']);
  state.readOverrides.delete(`users/reader/timeTrackingResults/${older.operationId}`);
  slowRead.reject(new FirebaseError('unavailable', 'offline'));
  await settle();
  stop();
  assert.equal(callsNamed('acknowledge').length, 1, 'only the tap acknowledged its refusal');
  assert.deepEqual(get(errors), []);
});

test('a refusal the tap could not read is left to recovery, which reports it', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  state.handlers.set('context', () => contextAnswer(null));
  let reads = 0;
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as { intent: TimerIntent };
    refusedRow(intent, entry('work', 'Deep work'));
    // The tap's read finds the client offline; recovery's later read works.
    state.readOverrides.set(`users/reader/timeTrackingResults/${intent.operationId}`, () => {
      reads += 1;
      state.readOverrides.delete(`users/reader/timeTrackingResults/${intent.operationId}`);
      return Promise.reject(new FirebaseError('unavailable', 'offline'));
    });
    return { accepted: true, operationId: intent.operationId };
  });
  await start(threeggle).done;
  assert.equal(reads, 1);
  await recovering(settle);
  assert.deepEqual(get(errors).map((error: { message: string }) => error.message),
    ['Threeggle was tracking “Deep work”, so reading “Dune” did not start. Start it again to switch.']);
});

test('a recovered refusal keeps its banner when the acknowledge times out', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => { throw new FirebaseError('functions/deadline-exceeded', 'deadline'); });
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  const missed = savedIntent('start', Date.now());
  refusedRow(missed, entry('work', 'Deep work'));
  await recovering(settle);
  assert.ok(get(errors).some((error: { message: string }) =>
    error.message === 'Threeggle was tracking “Deep work”, so reading “Dune” did not start. Start it again to switch.'));
});

test('a receipt read the rules refuse is thrown, not treated as unknown', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as { intent: TimerIntent };
    state.readOverrides.set(`users/reader/timeTrackingResults/${intent.operationId}`,
      () => Promise.reject(new FirebaseError('permission-denied', 'denied')));
    return { accepted: true, operationId: intent.operationId };
  });
  const { done } = start(threeggle);
  await assert.rejects(done, /denied/);
});

// --- Recovery pass --------------------------------------------------------

test('saved operations replay before the profile and books arrive', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  serverAccepts(() => undefined);
  userStore.set(undefined);
  booksStore.set(undefined);
  const intent = savedIntent('stop', Date.now() - 60_000);
  state.outbox.set(intent.operationId, pendingOperation('reader', intent, 'accept'));
  await recovering(settle);
  assert.equal(accepts().length, 1);
  assert.equal(state.outbox.size, 0);
  assert.equal(callsNamed('sweep').length, 1);
});

test('with nothing saved, recovery waits for the books before deciding', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  userStore.set(null);
  booksStore.set(undefined);
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 0);
  assert.deepEqual(get(errors), []);
});

test('a sweep that outlives its client deadline is not reported as a failure', async () => {
  state.handlers.set('sweep', () => { throw new FirebaseError('functions/deadline-exceeded', 'deadline'); });
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  await recovering(settle);
  assert.equal(callsNamed('sweep').length, 1);
  assert.deepEqual(get(errors), []);

  reset();
  state.handlers.set('sweep', () => { throw new FirebaseError('functions/internal', 'internal'); });
  await recovering(settle);
  assert.match(get(errors)[0].message, /Timer recovery could not finish/);
});

// Source checks: functions.ts reads import.meta.env at load, and BookList is
// a component, so neither runs in node.
const functionsSource = readFileSync('src/lib/firebase/functions.ts', 'utf8');

test('callables the UI awaits on a tap carry the ten-second deadline', () => {
  assert.match(functionsSource, /export const INTERACTIVE_TIMEOUT_MS = 10_000;/);
  for (const name of [
    'timetracking-context', 'timetracking-accept', 'timetracking-inspect',
    'catalog-workreaders', 'catalog-search', 'booksapi-lookupisbn', 'timetracking-acknowledge',
  ]) {
    assert.match(functionsSource, new RegExp(`\\(fns, '${name}', interactive\\)`), name);
  }
  assert.match(functionsSource, /\(fns, 'timetracking-sweep', \{ timeout: SWEEP_TIMEOUT_MS \}\)/);
});

test('only admin code imports the admin callables and their decoders', () => {
  assert.doesNotMatch(functionsSource, /adminCatalog/);
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
  const importers = files('src').filter((file) =>
    /\.(ts|svelte)$/.test(file) && /firebase\/adminFunctions\.ts/.test(readFileSync(file, 'utf8')));
  assert.ok(importers.length > 0);
  for (const file of importers) {
    assert.match(file, /^src\/(routes\/admin\/|lib\/components\/admin\/|lib\/admin\.ts$)/, file);
  }
});

test('the finished list opens no timer-controls listener and renders in pages', () => {
  const source = readFileSync('src/lib/components/BookList.svelte', 'utf8');
  assert.match(source, /let isThreeggle = \$derived\(connection\.provider === "threeggle"\);/);
  assert.match(source, /if \(finished \|\| !isThreeggle\) return; \/\/ timer controls only gate Threeggle starts\n\s*return watchTimerControls\(/);
  assert.match(source, /\{#each shownBooks as book \(book\.id\)\}/);
  assert.match(source, /let shownBooks = \$derived\(finished \? books\.slice\(0, finishedShown\) : books\);/);
});

test('the reading list gates starts on the timer controls only through timerStartBlock', () => {
  // Rendering needs Svelte, so this reads the source: a None or Toggl start
  // must not wait on configuration/timeTracking (timerStartBlock's own
  // cases are in time-tracking.test.ts), and the Threeggle refusal alerts.
  const source = readFileSync('src/lib/components/BookList.svelte', 'utf8');
  assert.match(source, /let startBlock = \$derived\(timerStartBlock\(connection\.provider, timerControls\)\);/);
  // Declaration, watcher, derived gate: nothing else reads the controls.
  assert.equal(source.match(/\btimerControls\b/g)?.length, 3);
  assert.match(source, /if \(timerPending \|\| startBlock === "loading"\) return;\n\s*if \(startBlock === "disabled"\) \{ alert\("New Threeggle timers are temporarily disabled\./);
  // Both start buttons, desktop and mobile.
  assert.equal(source.match(/anyTimerRunning \|\| !userLoaded \|\| startBlock === "loading"\}/g)?.length, 2);
});

// --- Refusals worth a banner are recent ------------------------------------

test('recovery leaves a refusal older than a day in the recovery list without a banner', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  // A day, written out: the bound itself is under test.
  assert.equal(REFUSAL_RECENT_MS, 86_400_000);
  const old = savedIntent('start', Date.now() - 86_400_000 - 60_000);
  const recent = savedIntent('start', Date.now() - 86_400_000 + 60_000);
  refusedRow(old, entry('work', 'Deep work'));
  refusedRow(recent, entry('work', 'Deep work'));
  // createdAt is the server's clock at acceptance.
  for (const intent of [old, recent]) {
    const path = `users/reader/timeTrackingQueue/${intent.operationId}`;
    state.docs.set(path, { ...state.docs.get(path), createdAt: Date.parse(intent.start) });
  }
  await recovering(settle);
  assert.deepEqual(callsNamed('acknowledge').map((call: { data: unknown }) => call.data),
    [{ operationId: recent.operationId, remoteChecked: true }], 'the old refusal is not acknowledged');
  assert.equal(get(errors).length, 1);
  assert.equal(state.reads.includes(`users/reader/timeTrackingResults/${old.operationId}`), false);
  assert.equal(state.docs.get(`users/reader/timeTrackingQueue/${old.operationId}`)?.resolution, null);
});

// createdAt is the server's clock; a device two hours ahead must not drop a
// refusal the server accepted 23 hours ago.
test('the recent-refusal cutoff is on the server clock when this device has measured it', async () => {
  state.handlers.set('sweep', () => ({ processed: 0 }));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  userStore.set({ timeTracking: threeggle });
  booksStore.set([]);
  const ahead = 2 * 3_600_000;
  measure(-ahead);
  const serverClock = Date.now() - ahead;
  const old = savedIntent('start', serverClock - 25 * 3_600_000);
  const recent = savedIntent('start', serverClock - 23 * 3_600_000);
  for (const intent of [old, recent]) {
    refusedRow(intent, entry('work', 'Deep work'));
    const path = `users/reader/timeTrackingQueue/${intent.operationId}`;
    state.docs.set(path, { ...state.docs.get(path), createdAt: Date.parse(intent.start) });
  }
  await recovering(settle);
  assert.deepEqual(callsNamed('acknowledge').map((call: { data: unknown }) => call.data),
    [{ operationId: recent.operationId, remoteChecked: true }]);
});

test('a legacy Toggl create is offered for acknowledgement by the server clock', () => {
  const sixHours = 21_600_000;
  const row = (claimedAt: number) => (field: string) => ({
    type: 'create', status: 'processing', attempts: 5, claimedAt: { toMillis: () => claimedAt },
  } as Record<string, unknown>)[field];
  const server = 1_800_000_000_000;
  assert.equal(legacyAcknowledgeable(row(server - sixHours - 1), server), true);
  assert.equal(legacyAcknowledgeable(row(server - sixHours + 60_000), server), false);
  // The Settings list passes serverNow(), not the device clock.
  const settings = readFileSync(new URL('../src/lib/components/TimeTrackingSettings.svelte', import.meta.url), 'utf8');
  assert.match(settings, /legacyAcknowledgeable\(\s*\(field\) => row\.get\(field\),\s*serverNow\(\),\s*\)/);
});

test('the recent-refusal query has its composite index', () => {
  const parsed = JSON.parse(readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8')) as {
    indexes: { collectionGroup: string; queryScope: string; fields: { fieldPath: string; order: string }[] }[];
  };
  assert.ok(parsed.indexes.some((index) =>
    index.collectionGroup === 'timeTrackingQueue' && index.queryScope === 'COLLECTION' &&
    JSON.stringify(index.fields.map((field) => field.fieldPath)) === JSON.stringify(['errorCode', 'resolution', 'createdAt']) &&
    index.fields[2].order === 'ASCENDING'));
});

// --- This device's clock ------------------------------------------------------

// An answer from a server whose clock is `offset` ahead of this device, as
// if the call took no time.
const serverClock = (offset: number) => {
  const now = Date.now() + offset;
  return { clock: { receivedAt: now, repliedAt: now } };
};
// A measurement of `offset`, taken with no network delay.
function measure(offset: number): void {
  const probe = clockProbe();
  rememberClockSample({ clock: { receivedAt: probe.sentAt + offset, repliedAt: probe.sentAt + offset } }, probe, probe.sentAt, probe.sentMonotonic);
}
const near = (actual: number | null | undefined, expected: number, what: string) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1_000, `${what}: ${actual}`);
const ackOf = (operationId: string) => (state.batches.flat().find((op: unknown) =>
  (op as string[])[1] === `users/reader/timerOperations/${operationId}`) as [string, string, Record<string, unknown>])[2];
const rowOf = (operationId: string) => (state.batches.flat().find((op: unknown) =>
  (op as string[])[1] === `users/reader/timeTrackingQueue/${operationId}`) as [string, string, Record<string, unknown>])[2];
const RELEASED_ROW_KEYS = ['attempts', 'claimedAt', 'createdAt', 'errorCode', 'intent', 'prepared', 'resolution', 'retryAt', 'rowCounted', 'status', 'successorId', 'version'];

test('warm-ups and accepts send their clock, and the answers measure it', async () => {
  state.handlers.set('accept', (data: unknown) =>
    (data as { warmup?: true }).warmup ? { warm: true, ...serverClock(7_200_000) } : { accepted: true, ...serverClock(7_200_000) });
  const before = Date.now();
  warmTimerCallables(false, Date.now() + 365 * 86_400_000);
  await settle();
  const warmup = callsNamed('accept')[0].data as { warmup: true; sentAt: number; installId: string; clockOffset?: number };
  assert.ok(warmup.sentAt >= before && warmup.sentAt <= Date.now());
  assert.equal(warmup.installId, installId());
  assert.equal(Object.hasOwn(warmup, 'clockOffset'), false, 'nothing measured yet');
  near(knownClockOffset(), 7_200_000, 'the warm-up measured the clock');
  const stop = savedIntent('stop', Date.now() - 600_000);
  state.outbox.set(stop.operationId, pendingOperation('reader', stop, 'accept'));
  // The stop's own reply may keep a lower-delay sample, so the estimate is
  // read before the call, not after it.
  const estimate = knownClockOffset();
  await reconcileTimerOutbox('reader');
  const sent = accepts().at(-1)?.data as AcceptData & { sentAt: number; installId: string; clockOffset: number };
  assert.equal(sent.intent.operationId, stop.operationId);
  assert.ok(sent.sentAt >= before && sent.sentAt <= Date.now());
  assert.equal(sent.installId, installId());
  assert.equal(sent.clockOffset, estimate, 'the estimate goes with the call');
  assert.equal(installId(), suiteInstall, 'one id per install, for the whole suite');
});

test('an offline stop carries the measured offset on its acknowledgement, never on its queue row', async () => {
  measure(7_200_000);
  const intent = savedIntent('stop', Date.now() - 600_000);
  const timer = {
    version: 2, timerId: intent.timerId, operationId: crypto.randomUUID(), connection: threeggle, state: 'remote',
    start: intent.start, claimedAt: Date.parse(intent.start), remote: intent.remote, queueId: null, errorCode: null,
  } as const;
  state.outbox.set(intent.operationId, pendingOperation('reader', intent, 'batch', timer));
  await reconcileTimerOutbox('reader');
  assert.equal(ackOf(intent.operationId).clockOffset, 7_200_000);
  assert.equal(Object.hasOwn(ackOf(intent.operationId), 'startClockOffset'), false);
  assert.deepEqual(Object.keys(rowOf(intent.operationId)).sort(), RELEASED_ROW_KEYS);
  assert.deepEqual(rowOf(intent.operationId).intent, intent, 'the intent keeps the device time');

  // Never measured: no offset at all.
  forgetClockOffset();
  state.batches.length = 0;
  const next = savedIntent('stop', Date.now() - 600_000);
  state.outbox.set(next.operationId, pendingOperation('reader', next, 'batch', { ...timer, timerId: next.timerId }));
  await reconcileTimerOutbox('reader');
  assert.equal(Object.hasOwn(ackOf(next.operationId), 'clockOffset'), false);
  assert.deepEqual(Object.keys(rowOf(next.operationId)).sort(), RELEASED_ROW_KEYS);
});

// A local timer may be stopped on another device; its start keeps the
// offset of the clock that stamped it beside the timer, on the book.
test('a local start keeps this device\'s offset and install beside the timer, never in it', async () => {
  const none: Connection = { provider: 'none', revision: 'r' };
  measure(-7_200_000);
  await start(none).done;
  await settle();
  const [, , started] = state.batches[0].find((op: unknown) => (op as string[])[0] === 'update') as [string, string, { activeTimer: Record<string, unknown>; activeTimerClock: unknown }];
  assert.deepEqual(started.activeTimerClock, { timerId: started.activeTimer.timerId, startClockOffset: -7_200_000, installId: installId() });
  assert.equal(Object.keys(started.activeTimer).length, 10, 'the released timer shape');
  const claim = state.batches[0].find((op: unknown) => (op as string[])[1] === 'users/reader/timerLifecycle/current') as [string, string, { timer: unknown }];
  assert.deepEqual(claim[2].timer, started.activeTimer);

  forgetClockOffset();
  state.batches.length = 0;
  await start(none).done;
  await settle();
  const [, , unmeasured] = state.batches[0].find((op: unknown) => (op as string[])[0] === 'update') as [string, string, { activeTimerClock: unknown }];
  assert.equal(unmeasured.activeTimerClock, null);
});

function localStop(startClock: TimerStartClock) {
  const stop = { ...savedIntent('stop', Date.now() - 600_000), remote: null };
  const timer = {
    version: 2, timerId: stop.timerId, operationId: crypto.randomUUID(), connection: threeggle, state: 'local',
    start: stop.start, claimedAt: Date.parse(stop.start), remote: null, queueId: null, errorCode: null,
  } as const;
  state.outbox.set(stop.operationId, pendingOperation('reader', stop, 'batch', timer, null, { ...startClock, timerId: stop.timerId }));
  return stop;
}

test('a local timer stopped on another device carries both clocks: the start\'s and the stopping device\'s', async () => {
  measure(3_600_000);
  const stop = localStop({ timerId: '', startClockOffset: -7_200_000, installId: crypto.randomUUID() });
  await reconcileTimerOutbox('reader');
  assert.equal(ackOf(stop.operationId).clockOffset, 3_600_000);
  assert.equal(ackOf(stop.operationId).startClockOffset, -7_200_000);
  const book = state.batches.flat().find((op: unknown) => (op as string[])[1] === 'users/reader/books/book-1') as [string, string, Record<string, unknown>];
  assert.deepEqual(book[2], { activeTimer: null, activeTimerClock: null });
  // Unmeasured here, and started elsewhere: only the start is known.
  forgetClockOffset();
  state.batches.length = 0;
  const unmeasured = localStop({ timerId: '', startClockOffset: -7_200_000, installId: crypto.randomUUID() });
  await reconcileTimerOutbox('reader');
  assert.equal(Object.hasOwn(ackOf(unmeasured.operationId), 'clockOffset'), false);
  assert.equal(ackOf(unmeasured.operationId).startClockOffset, -7_200_000);
});

// The red-team case: a phone two minutes fast, measured at the start, then
// locked (the measurement is gone) before an offline stop on the same phone.
test('a local timer started and stopped on this install, unmeasured at the stop, puts both ends on the start\'s clock', async () => {
  const stop = localStop({ timerId: '', startClockOffset: -120_000, installId: installId() });
  await reconcileTimerOutbox('reader');
  assert.equal(ackOf(stop.operationId).clockOffset, -120_000);
  assert.equal(ackOf(stop.operationId).startClockOffset, -120_000);
  // A live measurement still wins.
  state.batches.length = 0;
  measure(-118_000);
  const measured = localStop({ timerId: '', startClockOffset: -120_000, installId: installId() });
  await reconcileTimerOutbox('reader');
  assert.equal(ackOf(measured.operationId).clockOffset, -118_000);
});

test('the round trip measures the offset without its network delay, keeps the best sample, and drops it after a clock jump', () => {
  // The device is 7 200 s behind. The call takes 100 ms each way, and the
  // server spends 50 ms on it.
  const sent = { sentAt: 1_000_000, sentMonotonic: 500 };
  rememberClockSample({ clock: { receivedAt: 8_200_100, repliedAt: 8_200_150 } }, sent, 1_000_250, 750);
  assert.equal(knownClockOffset(1_000_250, 750), 7_200_000);
  // A slow call (20 s on the way in) is a worse sample and is not kept,
  // though its one-way time alone would read 20 s of extra skew.
  const slow = { sentAt: 2_000_000, sentMonotonic: 1_000_500 };
  rememberClockSample({ clock: { receivedAt: 9_220_000, repliedAt: 9_220_000 } }, slow, 2_020_000, 1_020_500);
  assert.equal(knownClockOffset(2_020_000, 1_020_500), 7_200_000);
  // A faster one replaces it.
  const fast = { sentAt: 3_000_000, sentMonotonic: 2_000_500 };
  rememberClockSample({ clock: { receivedAt: 10_200_010, repliedAt: 10_200_010 } }, fast, 3_000_020, 2_000_520);
  assert.equal(knownClockOffset(3_000_020, 2_000_520), 7_200_000);
  rememberClockSample({ clock: { receivedAt: 10_200_515, repliedAt: 10_200_515 } }, { sentAt: 3_000_500, sentMonotonic: 2_001_000 }, 3_000_510, 2_001_010);
  assert.equal(knownClockOffset(3_000_510, 2_001_010), 7_200_010, 'the 10 ms sample beat the 20 ms one');
  // A wall clock moved during the call makes the sample meaningless.
  forgetClockOffset();
  rememberClockSample({ clock: { receivedAt: 8_200_100, repliedAt: 8_200_100 } }, sent, 1_000_200 + CLOCK_JUMP_MS + 1, 700);
  assert.equal(knownClockOffset(1_000_200 + CLOCK_JUMP_MS + 1, 700), null);
  // One measured, then the wall clock jumps against the monotonic clock.
  rememberClockSample({ clock: { receivedAt: 8_200_000, repliedAt: 8_200_000 } }, { sentAt: 1_000_000, sentMonotonic: 500 }, 1_000_000, 500);
  assert.equal(knownClockOffset(1_060_000, 60_500), 7_200_000, 'both clocks moved a minute');
  assert.equal(knownClockOffset(1_060_000 + CLOCK_JUMP_MS + 1, 60_500), null, 'the wall clock was set forward');
  assert.equal(knownClockOffset(1_060_000, 60_500), null, 'and stays forgotten');
  // Once dropped, any sample is taken again.
  rememberClockSample({ clock: { receivedAt: 8_200_000, repliedAt: 8_200_000 } }, { sentAt: 1_000_000, sentMonotonic: 500 }, 1_005_000, 5_500);
  assert.equal(knownClockOffset(1_005_000, 5_500), 7_197_500);
  rememberClockSample({ warm: true }, { sentAt: 0, sentMonotonic: 0 }, 1_005_000, 5_500);
  assert.equal(knownClockOffset(1_005_000, 5_500), 7_197_500, 'an answer from an older server keeps the last measurement');
  for (const clock of [{ receivedAt: '5', repliedAt: 5 }, { receivedAt: 6, repliedAt: 5 }, { receivedAt: 5 }])
    assert.throws(() => rememberClockSample({ clock }, { sentAt: 0, sentMonotonic: 0 }), JSON.stringify(clock));
});

test('an offset that rounds from just below zero is stored as 0, never -0', () => {
  // Server stamps that sum to -1 ms over an instant round trip: the raw
  // offset is -0.5 ms, which Math.round makes -0. Firestore would store -0
  // as a double, and the rules take only an int clock offset.
  const probe = { sentAt: 1_000_000, sentMonotonic: 500 };
  rememberClockSample({ clock: { receivedAt: 999_999, repliedAt: 1_000_000 } }, probe, 1_000_000, 500);
  const offset = knownClockOffset(1_000_000, 500);
  assert.ok(Object.is(offset, 0), `offset ${Object.is(offset, -0) ? '-0' : offset}`);
});

test('serverNow moves this device clock by the measured offset, and is the device clock without one', () => {
  assert.equal(serverNow(1_000_000, 500), 1_000_000);
  rememberClockSample({ clock: { receivedAt: 1_000_000 - 7_200_000, repliedAt: 1_000_000 - 7_200_000 } }, { sentAt: 1_000_000, sentMonotonic: 500 }, 1_000_000, 500);
  assert.equal(serverNow(1_060_000, 60_500), 1_060_000 - 7_200_000);
  assert.equal(serverNow(1_060_000 + CLOCK_JUMP_MS + 1, 60_500), 1_060_000 + CLOCK_JUMP_MS + 1, 'a jumped clock forgets it');
});

test('the stop form, the running display, the review and the recovered reading use the corrected times', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const list = read('../src/lib/components/BookList.svelte');
  assert.match(list, /const startClock = book\.activeTimerClock;\s*const stopped = correctedStop\(intent, deviceOffset\(startClock, knownClockOffset\(\), installId\(\)\), startClock\?\.startClockOffset \?\? null\);/);
  assert.match(list, /pendingOperation\(userId,intent,[^)]*,timer,null,book\.activeTimerClock\)/);
  // The running display reads v2 timers on the server's clock.
  assert.equal((list.match(/timerElapsed\(book\.activeTimer, book\.activeTimerClock\)/g) ?? []).length, 2);
  assert.match(list, /formatElapsed\(runningElapsed\(timer, startClock, now, deviceOffset\(startClock, knownClockOffset\(\), installId\(\)\)\)\)/);
  const settings = read('../src/lib/components/TimeTrackingSettings.svelte');
  assert.match(settings, /const clock = decodeStopClock\(\s*\(\s*await getDocFromServer\(\s*doc\(db, "users", uid, "timerOperations", row\.intent\.operationId\),/);
  assert.match(settings, /correctedStop\(\s*row\.intent,\s*clock\.clockOffset,\s*clock\.startClockOffset,\s*\)/);
  assert.match(settings, /correctedStop\(row\.intent, clockOffset, startClockOffset\)/);
  assert.match(settings, /recoverReading\(\s*row,\s*null,\s*deviceOffset\(row\.startClock, knownClockOffset\(\), installId\(\)\),\s*row\.startClock\?\.startClockOffset \?\? null,\s*\)/);
});

test('inline delivery on accept skips both server ack and receipt reads for starts and refusals', async () => {
  state.handlers.set('context', () => contextAnswer(null));
  state.handlers.set('acknowledge', () => ({ accepted: true }));
  let attempt = 0;
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    attempt += 1;
    return attempt === 1
      ? {
          accepted: true,
          operationId: intent.operationId,
          delivery: { status: 'terminal', response: runningChanged(entry('work', 'Deep work'))(intent.operationId) },
        }
      : {
          accepted: true,
          operationId: intent.operationId,
          delivery: { status: 'synced', response: started(intent.operationId) },
        };
  });
  const { prompts, done } = start(threeggle, [true]);
  await done;
  assert.deepEqual(prompts, ['Deep work']);
  assert.equal(accepts().length, 2);
  assert.equal(state.outbox.size, 0, 'outbox rows cleared from the callable confirmation');
  assert.deepEqual(state.reads, [], 'no getDocFromServer reads for timerOperations or timeTrackingResults');
});

test('inline delivery on online stop resolves interval or surfaces review without Firestore listeners', async () => {
  const stop = savedIntent('stop', Date.now() - 120_000);
  const expectedInterval = {
    start: '2026-12-19T10:00:00.000Z',
    end: '2026-12-19T10:15:00.000Z',
  };
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    return {
      accepted: true,
      operationId: intent.operationId,
      delivery: { status: 'synced', interval: expectedInterval },
    };
  });
  const { delivery } = await submitTimerOperation(pendingOperation('reader', stop, 'accept'));
  const interval = await waitForTimerStop('reader', stop.operationId, new AbortController().signal, delivery, true);
  assert.deepEqual(interval, expectedInterval);
  assert.equal(state.outbox.size, 0);
  assert.deepEqual(state.reads, []);

  // Terminal inline delivery rejects with the review error without opening listeners.
  const failedStop = savedIntent('stop', Date.now() - 120_000);
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    return {
      accepted: true,
      operationId: intent.operationId,
      delivery: { status: 'terminal' },
    };
  });
  const { delivery: failedDelivery } = await submitTimerOperation(pendingOperation('reader', failedStop, 'accept'));
  await assert.rejects(
    waitForTimerStop('reader', failedStop.operationId, new AbortController().signal, failedDelivery, true),
    /remote stop needs review/,
  );
});

test('inline delivery is ignored when operationId is unconfirmed, and slow online stops open fallback listeners after 2.5s', async (t) => {
  // Mismatched operationId must not trust inline delivery or skip server ack/receipt checks.
  state.handlers.set('context', () => contextAnswer(null));
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    state.docs.set(`users/reader/timerOperations/${intent.operationId}`, { intent });
    state.docs.set(`users/reader/timeTrackingResults/${intent.operationId}`, { response: started(intent.operationId) });
    return {
      accepted: true,
      operationId: '00000000-0000-0000-0000-000000000000',
      delivery: { status: 'terminal', response: runningChanged(entry('wrong', 'Wrong'))(intent.operationId) },
    };
  });
  const { prompts, done } = start(threeggle, []);
  await done;
  assert.deepEqual(prompts, [], 'unconfirmed inline refusal must be ignored');
  assert.ok(state.reads.some((path: string) => path.includes('timerOperations')), 'fell back to server ack read');
  assert.ok(state.reads.some((path: string) => path.includes('timeTrackingResults')), 'fell back to server receipt read');

  // Slow online stop opens fallback Firestore listeners at 2.5s before the 15s deadline.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  state.allowListeners = true;
  const stop = savedIntent('stop', Date.now() - 120_000);
  const expectedInterval = { start: '2026-12-19T10:00:00.000Z', end: '2026-12-19T10:20:00.000Z' };
  const hung = deferred<unknown>();
  t.after(() => hung.resolve({ accepted: true, operationId: stop.operationId }));
  state.handlers.set('accept', (data: unknown) => (data as { warmup?: true }).warmup ? { warm: true } : hung.promise);
  state.docs.set(`users/reader/timeTrackingResults/${stop.operationId}`, { interval: expectedInterval });
  const { delivery } = await submitTimerOperation(pendingOperation('reader', stop, 'accept'));
  let resolved: unknown = 'pending';
  const wait = waitForTimerStop('reader', stop.operationId, new AbortController().signal, delivery, true)
    .then((value) => { resolved = value; });
  await settle();
  assert.equal(resolved, 'pending', 'no fallback listener before the 2.5s grace period');
  assert.deepEqual(state.listeners, [], 'no listeners attached before 2.5s');
  t.mock.timers.tick(2499);
  await settle();
  assert.equal(resolved, 'pending', 'still no fallback listener at 2499ms');
  assert.deepEqual(state.listeners, [], 'no listeners attached at 2499ms');
  t.mock.timers.tick(1);
  await wait;
  assert.deepEqual(resolved, expectedInterval, 'fallback listener delivered the interval after 2.5s');
  assert.deepEqual(
    [...state.listeners].sort(),
    [
      `users/reader/timeTrackingQueue/${stop.operationId}`,
      `users/reader/timeTrackingResults/${stop.operationId}`,
    ],
    'both queue and results fallback listeners open at 2500ms',
  );
  assert.equal(state.activeListeners.size, 0, 'both fallback listeners are unsubscribed after resolution');

  // Verify timer-stop telemetry distinguishes source and outcome cleanly.
  const latestEvent = () => launchReport().events.at(-1);
  assert.deepEqual(latestEvent()?.detail, { source: 'listener', outcome: 'interval' });

  // Abort after listeners open must still record source: none, outcome: aborted.
  const abortController = new AbortController();
  const stopAbort = savedIntent('stop', Date.now() - 60_000);
  const abortedWait = waitForTimerStop('reader', stopAbort.operationId, abortController.signal);
  await settle();
  abortController.abort();
  assert.equal(await abortedWait, null);
  assert.deepEqual(latestEvent()?.detail, { source: 'none', outcome: 'aborted' });

  // Timeout after listeners open must record source: none, outcome: timeout.
  const stopTimeout = savedIntent('stop', Date.now() - 60_000);
  const timeoutWait = waitForTimerStop('reader', stopTimeout.operationId, new AbortController().signal);
  await settle();
  t.mock.timers.tick(15_000);
  assert.equal(await timeoutWait, null);
  assert.deepEqual(latestEvent()?.detail, { source: 'none', outcome: 'timeout' });

  // Rejected inline delivery records source: inline, outcome: rejected.
  const stopRejected = savedIntent('stop', Date.now() - 60_000);
  await assert.rejects(
    waitForTimerStop(
      'reader',
      stopRejected.operationId,
      new AbortController().signal,
      Promise.resolve({ state: 'rejected', operationId: stopRejected.operationId }),
      true,
    ),
  );
  assert.deepEqual(latestEvent()?.detail, { source: 'inline', outcome: 'rejected' });

  // Verify timer-start only records 'started' on confirmed success.
  t.mock.timers.reset();
  state.handlers.set('context', (data: unknown) => (data as { warmup?: true }).warmup ? { warm: true } : contextAnswer(null));
  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    return { accepted: true, operationId: intent.operationId, delivery: { status: 'paused' } };
  });
  await start(threeggle, []).done;
  assert.deepEqual(latestEvent()?.detail, { inline: true, outcome: 'unknown' });

  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    return { accepted: true, operationId: intent.operationId };
  });
  await start(threeggle, []).done;
  assert.deepEqual(latestEvent()?.detail, { inline: false, outcome: 'unknown' });

  state.handlers.set('accept', (data: unknown) => {
    if ((data as { warmup?: true }).warmup) return { warm: true };
    const { intent } = data as AcceptData;
    return {
      accepted: true,
      operationId: intent.operationId,
      delivery: { status: 'synced', response: started(intent.operationId) },
    };
  });
  await start(threeggle, []).done;
  assert.deepEqual(latestEvent()?.detail, { inline: true, outcome: 'started' });
});
