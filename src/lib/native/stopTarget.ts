// Which book a lock-screen Stop stops, and when. Kept apart from
// protocol.ts because the Reading list loads this in every browser, while
// the rest of the protocol loads only inside the iPhone shell.
import type { TimerV2 } from '../../../shared/timeTracking.ts';
import type { Book } from '../interfaces/book.ts';

export type StopRequest = { timerId: string; atMs: number };

// The stop time for a lock-screen Stop: the tap time, never before the
// timer started and never in the future. All three are on the phone's
// clock, the one the tap was stamped on.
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
// deviceStart is the timer's start on this device's clock
// (startOnThisDevice in timerClock.ts).
export function stopTarget(
  books: readonly Book[],
  request: StopRequest,
  nowMs: number,
  claim: ClaimView,
  deviceStart: (book: Book, timer: TimerV2) => number,
): { book: Book; atMs: number } | 'wait' | null {
  if (typeof claim === 'object' && claim.shown !== request.timerId) return null;
  for (const book of books) {
    const timer = book.activeTimer;
    if (timer === null || !('version' in timer) || timer.timerId !== request.timerId) continue;
    if (timer.state === 'starting' || claim === 'pending') return 'wait';
    return { book, atMs: stopAtMs(request.atMs, deviceStart(book, timer), nowMs) };
  }
  return 'wait';
}
