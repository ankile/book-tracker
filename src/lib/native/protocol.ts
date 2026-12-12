// The web side of the iPhone shell's message protocol
// (docs/ios-live-activity.md, "Which timers show" and "Web ↔ shell
// bridge"). Pure: no Firebase, no DOM, so the rules are unit-tested.
import { decodeClaimV2 } from '../../../shared/timeTracking.ts';
import type { TimerV2 } from '../../../shared/timeTracking.ts';
import { isOperationId, wireRecord } from '../../../shared/time-tracking-api.ts';
import type { Book } from '../interfaces/book.ts';
import type { StopRequest } from './stopTarget.ts';

export type TimerPayload = {
  timerId: string;
  bookId: string;
  title: string;
  currentPage: number;
  pageCount: number;
  startedAtMs: number;
};

export type ShellMessage =
  | { type: 'hello' }
  | { type: 'register'; uid: string; secret: string }
  | { type: 'timer'; uid: string; timer: TimerPayload | null }
  | { type: 'stopHandled'; timerId: string }
  | { type: 'signedOut' };


export type HelloReply = {
  deviceId: string;
  registeredUid: string | null;
  environment: 'development' | 'production';
  pendingStop: StopRequest | null;
};

// The timer the shell should show, from the raw claim document
// (undefined when users/{uid}/timerLifecycle/current does not exist).
export type ShownTimer = { timerId: string; bookId: string; startedAtMs: number };

export function shownTimer(claim: unknown): ShownTimer | null {
  // Only v2 claims drive the Live Activity; a missing or v1 claim shows nothing.
  if (!wireRecord(claim) || claim.version !== 2) return null;
  const decoded = decodeClaimV2(claim);
  if (decoded.state !== 'active') return null;
  const timer = decoded.timer;
  if (timer.state !== 'local' && timer.state !== 'starting' && timer.state !== 'remote') return null;
  return { timerId: timer.timerId, bookId: decoded.bookId, startedAtMs: Date.parse(timer.start) };
}

// Whether a snapshot may speak for the account: the server confirmed it, or
// this device wrote it. One served from the cache alone may be from before
// a timer started or stopped on another device.
export function confirmedSnapshot(metadata: { fromCache: boolean; hasPendingWrites: boolean }): boolean {
  return !metadata.fromCache || metadata.hasPendingWrites;
}

// book is the claim's book, or null when that document does not exist.
// startedAtMs is on the phone's clock, which the Live Activity counts up on:
// deviceStart reads it from the book's copy of the timer (startOnThisDevice
// in timerClock.ts). Until the book catches up with the claim it is the
// claim's start as stamped.
export function timerPayload(
  shown: ShownTimer | null,
  book: Book | null,
  deviceStart: (book: Book, timer: TimerV2) => number,
): TimerPayload | null {
  if (shown === null || book === null) return null;
  if (book.id !== shown.bookId) throw new Error(`Book ${book.id} is not the timer's book ${shown.bookId}.`);
  const timer = book.activeTimer;
  const own = timer !== null && 'version' in timer && timer.timerId === shown.timerId ? timer : null;
  return {
    timerId: shown.timerId,
    bookId: book.id,
    title: book.title,
    currentPage: book.currentPage,
    pageCount: book.pageCount,
    startedAtMs: own === null ? shown.startedAtMs : deviceStart(book, own),
  };
}

function fail(what: string): never {
  throw new TypeError(`Invalid ${what} from the iPhone app.`);
}

function epochMs(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(what);
  return value;
}

function stopRequest(value: unknown): StopRequest {
  if (!wireRecord(value) || !isOperationId(value.timerId)) fail('stop request');
  return { timerId: value.timerId, atMs: epochMs(value.atMs, 'stop time') };
}

export function decodeHelloReply(value: unknown): HelloReply {
  if (!wireRecord(value) || !isOperationId(value.deviceId)) fail('hello reply');
  const { registeredUid, environment, pendingStop } = value;
  if (registeredUid !== null && (typeof registeredUid !== 'string' || registeredUid === '')) fail('registered uid');
  if (environment !== 'development' && environment !== 'production') fail('environment');
  return {
    deviceId: value.deviceId,
    registeredUid,
    environment,
    pendingStop: pendingStop === null ? null : stopRequest(pendingStop),
  };
}

// The reply to a `timer` message: who the shell is registered to now. It
// drops its registration when the backend refuses its secret.
export function decodeTimerReply(value: unknown): { registeredUid: string | null } {
  if (!wireRecord(value)) fail('timer reply');
  const { registeredUid } = value;
  if (registeredUid !== null && (typeof registeredUid !== 'string' || registeredUid === '')) fail('registered uid');
  return { registeredUid };
}

// The detail of a `booktracker-native` window event.
export function decodeShellEvent(detail: unknown): StopRequest {
  if (!wireRecord(detail) || detail.v !== 1 || detail.type !== 'stop') fail('event');
  return stopRequest(detail);
}
