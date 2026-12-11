// Firestore's internal assertions (`FIRESTORE (<version>) INTERNAL ASSERTION
// FAILED: …`, including the follow-up "AsyncQueue is already failed") leave
// the client dead for the rest of the page: every listener stops and every
// write is refused, while the persisted cache and its pending writes are
// intact on disk. WebKit's IndexedDB is the usual trigger. A fresh page
// recovers them, so the first such failure reloads once. A second failure
// within RELOAD_WINDOW_MS is left to surface as it is: reloading again would
// loop on a cache that fails at every start.
const MARKER = 'book-tracker:firestore-assertion-reload';
const RELOAD_WINDOW_MS = 60_000;
const ASSERTION = /^FIRESTORE \([^)]*\) INTERNAL ASSERTION FAILED/;

export function isFirestoreAssertion(reason: unknown): boolean {
  return reason instanceof Error && ASSERTION.test(reason.message);
}

export function reloadAfterFirestoreAssertion(
  reason: unknown,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  now: number,
  reload: () => void,
): boolean {
  if (!isFirestoreAssertion(reason)) return false;
  const previous = Number(storage.getItem(MARKER) ?? Number.NaN);
  if (now - previous < RELOAD_WINDOW_MS) return false;
  storage.setItem(MARKER, String(now));
  reload();
  return true;
}

// Observes only: the event is not prevented, so the failure still reaches
// the console (and anything else listening) exactly as before.
export function reloadOnFirestoreAssertion(): void {
  if (typeof window === 'undefined') return;
  const handle = (reason: unknown) => {
    reloadAfterFirestoreAssertion(reason, sessionStorage, Date.now(), () => location.reload());
  };
  window.addEventListener('unhandledrejection', (event) => handle(event.reason));
  window.addEventListener('error', (event) => handle(event.error));
}
