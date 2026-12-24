import { FirebaseError } from 'firebase/app';
import { addError } from '../stores/errors.ts';
import { clockProbe, clockRequest, knownClockOffset, rememberClockSample } from './timerClock.ts';

// A cold timer callable adds about two seconds to a tap. Warming the
// callables while the reading list is visible moves that boot ahead of the
// reader's next action. An idle instance stays up for several minutes, so
// accept is warmed at most once per five minutes. A failed warm-up only
// means the next tap pays the boot, so its error is dropped.
//
// A gen1 instance serves one request at a time: a tap sent while the
// warm-up is still in flight finds the warm instance busy and boots a second
// one. The real call therefore waits for the warm-up to settle first, but
// no longer than a cold boot takes: a hung warm-up must not hold every
// accept, stops included, for its own ten-second deadline.
export const WARMUP_WAIT_MS = 2_500;
const ACCEPT_INTERVAL_MS = 5 * 60 * 1000;
let acceptWarmedAt = 0;
let acceptWarming: Promise<void> = Promise.resolve();

// An idle Threeggle reader's start needs the running activity, and fetching
// it on the tap put a second serial callable (0.7–1.3 s) in front of accept.
// The list fetches the real context ahead of the tap instead, and a start
// uses a snapshot at most two minutes old. A stale snapshot cannot switch the
// wrong activity: accept sends the observed activity as expectedRunning,
// Threeggle starts only if it still matches, and refuses with running_changed
// and the current activity otherwise, which re-prompts (timerStart.ts). The
// bound only limits how often a stale snapshot costs that extra round trip,
// and how often a visible list asks Threeggle again.
export const CONTEXT_FRESH_MS = 2 * 60 * 1000;

// Context failures that say nothing about the running activity: no route to
// the server (the SDK reports a failed fetch as internal), the client
// deadline, a server-side throw (Threeggle down or timing out), or the
// platform's 429 when every one of the callable's instances is busy (the SDK
// maps it to resource-exhausted; the context callable keeps no quota of its
// own).
const UNREACHABLE = [
  'functions/unavailable',
  'functions/deadline-exceeded',
  'functions/internal',
  'functions/resource-exhausted',
];
export function unreachable(error: unknown): boolean {
  if (error instanceof FirebaseError) return UNREACHABLE.includes(error.code);
  // Dynamic import('./functions.ts') rejects with a TypeError when the chunk
  // cannot be fetched (offline or transient network failure).
  return error instanceof TypeError;
}

type ContextFetch = {
  startedAt: number;
  // An unreachable prefetch is sent again by the next warm; a refusal (a
  // credential that needs repair) holds until the window ends, so a list
  // that keeps regaining focus does not ask the server each time. A tap
  // always asks again (timerContextForStart).
  failure: null | 'unreachable' | 'refused';
  // The context callable's undecoded answer (inspectResult decodes it).
  request: Promise<unknown>;
};
let context: ContextFetch | null = null;

function fetchContext(now: number, revision?: string): ContextFetch {
  const entry: ContextFetch = {
    startedAt: now,
    failure: null,
    request: import('./functions.ts')
      .then(({ timerContext }) =>
        timerContext({
          includeProjects: false,
          ...(revision ? { revision } : {}),
        }),
      )
      .then((result) => result.data),
  };
  // Observed here so an unused prefetch never reports an unhandled
  // rejection; a start that uses it still receives the failure.
  entry.request.catch((error: unknown) => {
    entry.failure = unreachable(error) ? 'unreachable' : 'refused';
  });
  return entry;
}

function usable(entry: ContextFetch | null, now: number): entry is ContextFetch {
  return entry !== null && entry.failure === null && now - entry.startedAt < CONTEXT_FRESH_MS;
}

function prefetchDue(entry: ContextFetch | null, now: number): boolean {
  return entry === null || entry.failure === 'unreachable' || now - entry.startedAt >= CONTEXT_FRESH_MS;
}

export function warmTimerCallables(prefetchContext: boolean, now = Date.now(), revision?: string): void {
  if (!navigator.onLine) return;
  if (now - acceptWarmedAt >= ACCEPT_INTERVAL_MS) {
    acceptWarmedAt = now;
    // The warm-up also measures this device's clock for offline stops
    // (timerClock.ts). Measure probe after the dynamic chunk loads so
    // chunk transfer time is not folded into RPC round-trip latency.
    const call = import('./functions.ts').then(({ timerAccept }) => {
      const probe = clockProbe();
      return timerAccept({
        warmup: true,
        ...clockRequest(probe, knownClockOffset()),
      }).then((reply) => ({ reply, probe }));
    });
    // The wait needs only the call settled. A malformed clock in the reply
    // is a server bug: it throws on its own chain, which shows it in the
    // app's error banner, and never reaches the wait: one bad warm-up must
    // not fail every accept until the next one.
    acceptWarming = call.then(
      () => {},
      () => {},
    );
    void call
      .then(
        ({ reply, probe }) => rememberClockSample(reply.data, probe),
        () => {},
      )
      .catch((error: unknown) =>
        addError(`The timer server sent an invalid clock reply: ${String(error)}`),
      );
  }
  // The real context call also boots and warms its instance.
  if (prefetchContext && prefetchDue(context, now)) context = fetchContext(now, revision);
}

// Settles when the latest accept warm-up has, or after WARMUP_WAIT_MS;
// never rejects.
export function acceptWarmupSettled(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => (timer = setTimeout(resolve, WARMUP_WAIT_MS)));
  return Promise.race([acceptWarming, cap]).then(() => clearTimeout(timer));
}

// The running activity for a start: a fresh or in-flight prefetch, else a
// new request. A snapshot answers one start, since the start (or a timer
// from another device) changes what is running. A prefetch that fails in
// flight is asked once more on the tap: it often went out on
// visibilitychange over sockets iOS had already dropped, and its failure
// says nothing about whether Threeggle is reachable now.
export function timerContextForStart(now = Date.now(), revision?: string): Promise<unknown> {
  const cached = context;
  context = null;
  if (!usable(cached, now)) return fetchContext(now, revision).request;
  return cached.request.catch(() => fetchContext(Date.now(), revision).request);
}

export function forgetTimerContext(): void {
  context = null;
}
