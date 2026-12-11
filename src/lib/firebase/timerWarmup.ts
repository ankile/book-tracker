import { timerAccept, timerContext } from './functions.ts';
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
type ContextFetch = {
  startedAt: number;
  failed: boolean;
  // The context callable's undecoded answer (inspectResult decodes it).
  request: Promise<unknown>;
};
let context: ContextFetch | null = null;

function fetchContext(now: number): ContextFetch {
  const entry: ContextFetch = {
    startedAt: now,
    failed: false,
    request: timerContext({ includeProjects: false }).then((result) => result.data),
  };
  // Observed here so an unused prefetch never reports an unhandled
  // rejection; a start that uses it still receives the failure.
  entry.request.catch(() => {
    entry.failed = true;
  });
  return entry;
}

function usable(entry: ContextFetch | null, now: number): entry is ContextFetch {
  return entry !== null && !entry.failed && now - entry.startedAt < CONTEXT_FRESH_MS;
}

export function warmTimerCallables(prefetchContext: boolean, now = Date.now()): void {
  if (!navigator.onLine) return;
  if (now - acceptWarmedAt >= ACCEPT_INTERVAL_MS) {
    acceptWarmedAt = now;
    // The warm-up also measures this device's clock for offline stops
    // (timerClock.ts).
    const probe = clockProbe();
    acceptWarming = timerAccept({
      warmup: true,
      ...clockRequest(probe, knownClockOffset()),
    }).then(
      (reply) => rememberClockSample(reply.data, probe),
      () => {},
    );
  }
  // The real context call also boots and warms its instance.
  if (prefetchContext && !usable(context, now)) context = fetchContext(now);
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
export function timerContextForStart(now = Date.now()): Promise<unknown> {
  const cached = context;
  context = null;
  if (!usable(cached, now)) return fetchContext(now).request;
  return cached.request.catch(() => fetchContext(Date.now()).request);
}

export function forgetTimerContext(): void {
  context = null;
}
