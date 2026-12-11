// A lock-screen Stop waiting for the Reading list. The bridge files it;
// the Reading list runs its normal stop flow for it once the books load.
import { writable } from 'svelte/store';
import { holdLaunchRelease } from '../app-update.ts';
import { Database } from '../firebase/db.ts';
import { addError } from '../stores/errors.ts';
import type { Book } from '../interfaces/book.ts';
import { stopTarget } from './stopTarget.ts';
import type { StopRequest } from './stopTarget.ts';
import { nativeShell, post } from './shell.ts';

const pending = writable<StopRequest | null>(null);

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
  let running = false;
  const run = async () => {
    // undefined books means the list has not loaded; an empty list has.
    if (running || books === undefined || request === null) return;
    const taken = request;
    const target = stopTarget(books, taken, Date.now());
    // Still starting: the next books snapshot tries again.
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
  return () => { stopBooks(); stopPending(); };
}
