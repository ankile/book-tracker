import { addError } from '../stores/errors.ts';

// Firestore's internal assertions (`FIRESTORE (<version>) INTERNAL ASSERTION
// FAILED: …`, including the follow-up "AsyncQueue is already failed") leave
// the client dead for the rest of the page: every listener stops and every
// write is refused, while the persisted cache and its pending writes are
// intact on disk. WebKit's IndexedDB is the usual trigger. A fresh page
// recovers them, so a failure reloads, at most MAX_RELOADS times per
// session and never twice within RELOAD_WINDOW_MS: a cache that fails at
// every start, or an assertion that recurs on every page, would otherwise
// reload forever and throw away whatever was being typed each time. A
// failure that is not reloaded tells the user, since the page can no
// longer save anything.
const RELOADED_AT = 'book-tracker:firestore-assertion-reload';
const RELOAD_COUNT = 'book-tracker:firestore-assertion-reloads';
const RELOAD_WINDOW_MS = 60_000;
const MAX_RELOADS = 2;
const ASSERTION = /^FIRESTORE \([^)]*\) INTERNAL ASSERTION FAILED/;
export const DEAD_CLIENT_MESSAGE = 'Saving stopped working. Reopen the app or reload the page to continue.';

export function isFirestoreAssertion(reason: unknown): boolean {
  return reason instanceof Error && ASSERTION.test(reason.message);
}

export function reloadAfterFirestoreAssertion(
  reason: unknown,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  now: number,
  reload: () => void,
  report: (message: string) => void,
): boolean {
  if (!isFirestoreAssertion(reason)) return false;
  const previous = Number(storage.getItem(RELOADED_AT) ?? Number.NaN);
  const count = Number(storage.getItem(RELOAD_COUNT) ?? 0);
  if (count >= MAX_RELOADS || now - previous < RELOAD_WINDOW_MS) {
    report(DEAD_CLIENT_MESSAGE);
    return false;
  }
  storage.setItem(RELOADED_AT, String(now));
  storage.setItem(RELOAD_COUNT, String(count + 1));
  reload();
  return true;
}

// Observes only: the event is not prevented, so the failure still reaches
// the console (and anything else listening) exactly as before.
export function reloadOnFirestoreAssertion(): void {
  if (typeof window === 'undefined') return;
  const handle = (reason: unknown) => {
    reloadAfterFirestoreAssertion(reason, sessionStorage, Date.now(), () => location.reload(), addError);
  };
  window.addEventListener('unhandledrejection', (event) => handle(event.reason));
  window.addEventListener('error', (event) => handle(event.error));
}
