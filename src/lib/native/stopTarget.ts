// Which book a lock-screen Stop stops, and when. Kept apart from
// protocol.ts because the Reading list loads this in every browser, while
// the rest of the protocol loads only inside the iPhone shell.
import type { Book } from '../interfaces/book.ts';

export type StopRequest = { timerId: string; atMs: number };

// The stop time for a lock-screen Stop: the tap time, never before the
// timer started and never in the future.
export function stopAtMs(atMs: number, startedAtMs: number, nowMs: number): number {
  return Math.min(nowMs, Math.max(atMs, startedAtMs));
}

// The book whose running v2 timer the request stops, and when it stops.
// 'wait' while that timer is still starting: it cannot be stopped until its
// start resolves, and the request keeps until then. null when no book has
// the timer.
export function stopTarget(
  books: readonly Book[],
  request: StopRequest,
  nowMs: number,
): { book: Book; atMs: number } | 'wait' | null {
  for (const book of books) {
    const timer = book.activeTimer;
    if (timer === null || !('version' in timer) || timer.timerId !== request.timerId) continue;
    if (timer.state === 'starting') return 'wait';
    return { book, atMs: stopAtMs(request.atMs, Date.parse(timer.start), nowMs) };
  }
  return null;
}
