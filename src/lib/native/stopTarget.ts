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

// What the claim says about a request's timer. `shown` is the timer id the
// confirmed claim shows (null: none). Until a claim is confirmed it is
// 'pending' while the device is online and 'offline' otherwise.
export type ClaimView = { shown: string | null } | 'pending' | 'offline';

// The book whose running v2 timer the request stops, and when it stops.
// null once the confirmed claim shows another timer or none: the timer is
// over. 'wait' in every other case where the stop cannot run yet: the timer
// is still starting, no book has it yet (books served from the cache may be
// from before it started on another device), or the device is online and
// the claim is not confirmed. Offline, the books this device has decide.
export function stopTarget(
  books: readonly Book[],
  request: StopRequest,
  nowMs: number,
  claim: ClaimView,
): { book: Book; atMs: number } | 'wait' | null {
  if (typeof claim === 'object' && claim.shown !== request.timerId) return null;
  for (const book of books) {
    const timer = book.activeTimer;
    if (timer === null || !('version' in timer) || timer.timerId !== request.timerId) continue;
    if (timer.state === 'starting' || claim === 'pending') return 'wait';
    return { book, atMs: stopAtMs(request.atMs, Date.parse(timer.start), nowMs) };
  }
  return 'wait';
}
