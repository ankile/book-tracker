// A lock-screen Stop waiting for the Reading list. The bridge files it;
// the Reading list runs its normal stop flow for it once the books load.
import { writable } from 'svelte/store';
import { holdLaunchRelease } from '../app-update.ts';
import { Database } from '../firebase/db.ts';
import { startOnThisDevice } from '../firebase/timerClock.ts';
import { addError } from '../stores/errors.ts';
import type { Book } from '../interfaces/book.ts';
import { stopTarget } from './stopTarget.ts';
import type { ClaimView, StopRequest } from './stopTarget.ts';
import { nativeShell, post } from './shell.ts';

const pending = writable<StopRequest | null>(null);
// The timer id the confirmed claim shows (null: none); undefined until the
// bridge has a confirmed claim.
const shown = writable<string | null | undefined>(undefined);

export function claimShows(timerId: string | null | undefined): void {
  shown.set(timerId);
}

export function clearStopRequest(): void {
  pending.set(null);
}

export function requestStop(request: StopRequest): void {
  // The stop flow must not be reloaded away by a new release.
  holdLaunchRelease();
  pending.set(request);
  if (window.location.pathname !== '/') {
    void import('$app/navigation').then(({ goto }) => goto('/'));
  }
}

// Outside the shell nothing is ever filed, so this subscribes to nothing.
export function consumeStopRequests(
  userId: string,
  stop: (book: Book, atMs: number) => Promise<void>,
): () => void {
  const shell = nativeShell();
  if (shell === null) return () => {};
  let books: Book[] | undefined;
  let request: StopRequest | null = null;
  let shownTimerId: string | null | undefined;
  let running = false;
  const run = async () => {
    // undefined books means the list has not loaded; an empty list has.
    if (running || books === undefined || request === null) return;
    const taken = request;
    const claim: ClaimView = shownTimerId !== undefined
      ? { shown: shownTimerId }
      : navigator.onLine ? 'pending' : 'offline';
    const target = stopTarget(books, taken, Date.now(), claim, startOnThisDevice);
    // The next books snapshot, claim or network change tries again.
    if (target === 'wait') return;
    running = true;
    pending.set(null);
    if (target !== null) await stop(target.book, target.atMs);
    await post(shell, { type: 'stopHandled', timerId: taken.timerId }).catch(() =>
      addError('The iPhone app did not take the stop. Reopen the app.'));
    running = false;
    void run();
  };
  const stopBooks = Database.getAllBooks(userId).subscribe((value) => { books = value; void run(); });
  const stopPending = pending.subscribe((value) => { request = value; void run(); });
  const stopShown = shown.subscribe((value) => { shownTimerId = value; void run(); });
  const onNetwork = () => void run();
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', onNetwork);
  return () => {
    stopBooks();
    stopPending();
    stopShown();
    window.removeEventListener('online', onNetwork);
    window.removeEventListener('offline', onNetwork);
  };
}
