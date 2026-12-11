import { timerAccept, timerContext } from './functions.ts';

// A cold timer callable adds about two seconds to a tap. Warming the
// callables while the reading list is visible moves that boot ahead of the
// reader's next action. An idle instance stays up for several minutes, so
// accept is warmed at most once per five minutes. A failed warm-up only
// means the next tap pays the boot, so its error is dropped.
//
// A gen1 instance serves one request at a time: a tap sent while the
// warm-up is still in flight finds the warm instance busy and boots a second
// one. The real call therefore waits for the warm-up to settle first.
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
// and keeps prefetches within the context callable's 60-per-hour quota.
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
    acceptWarming = timerAccept({ warmup: true }).then(
      () => {},
      () => {},
    );
  }
  // The real context call also boots and warms its instance.
  if (prefetchContext && !usable(context, now)) context = fetchContext(now);
}

// Settles when the latest accept warm-up has; never rejects.
export function acceptWarmupSettled(): Promise<void> {
  return acceptWarming;
}

// The running activity for a start: a fresh or in-flight prefetch, else a
// new request. A snapshot answers one start, since the start (or a timer
// from another device) changes what is running.
export function timerContextForStart(now = Date.now()): Promise<unknown> {
  const cached = context;
  context = null;
  return usable(cached, now) ? cached.request : fetchContext(now).request;
}

export function forgetTimerContext(): void {
  context = null;
}
