import { writable, type Readable, type Subscriber, type Unsubscriber } from 'svelte/store';

type Start<T> = (set: (value: T) => void) => Unsubscriber;

export interface CachedReadableOptions {
  // Optional delay before tearing down an idle healthy listener so back-to-back
  // subscribers (e.g. background profile publish + /me navigation) reuse its
  // warm snapshotDecoder cache instead of re-hydrating from IndexedDB.
  graceMs?: number;
  // When false, an unsubscribed listener tears down immediately so a failed
  // listener is never held warm and the next subscriber retries cleanly.
  shouldKeepWarm?: () => boolean;
  onLifecycle?: (event: 'start' | 'warm-hit' | 'stop') => void;
}

// A readable store that keeps its last value when nobody is listening.
// The underlying listener only runs while at least one component uses it
// (plus an optional idle grace window).
export function cachedReadable<T>(
  initialValue: T,
  start: Start<T>,
  options?: CachedReadableOptions,
): Readable<T> {
  const store = writable(initialValue);
  const graceMs = options?.graceMs ?? 0;
  const shouldKeepWarm = options?.shouldKeepWarm;
  const onLifecycle = options?.onLifecycle;
  let subscriberCount = 0;
  let stop: Unsubscriber | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;

  const teardown = () => {
    stop?.();
    stop = null;
    onLifecycle?.('stop');
  };

  return {
    subscribe(run: Subscriber<T>, invalidate?: () => void) {
      const unsubscribe = store.subscribe(run, invalidate);
      subscriberCount += 1;

      if (stopTimer !== null) {
        clearTimeout(stopTimer);
        stopTimer = null;
        if (shouldKeepWarm !== undefined && !shouldKeepWarm()) {
          teardown();
          onLifecycle?.('start');
          stop = start(store.set);
        } else {
          onLifecycle?.('warm-hit');
        }
      } else if (subscriberCount === 1) {
        onLifecycle?.('start');
        stop = start(store.set);
      }

      return () => {
        unsubscribe();
        subscriberCount -= 1;

        if (subscriberCount === 0) {
          if (graceMs > 0 && (shouldKeepWarm === undefined || shouldKeepWarm())) {
            stopTimer = setTimeout(() => {
              stopTimer = null;
              teardown();
            }, graceMs);
          } else {
            teardown();
          }
        }
      };
    },
  };
}
