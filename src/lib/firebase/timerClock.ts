// The accept callable answers every call with the server's clock: when the
// call arrived and when it answered (clock.receivedAt, clock.repliedAt).
// With this device's send time and the round trip on the monotonic clock,
// that gives one sample of the server clock minus this device's clock, the
// NTP way: the midpoint of the round trip with the server's processing
// time taken out, good to within half the network delay. The sample with
// the least network delay is kept, so one slow call (a cold boot, a mobile
// network) never replaces a good measurement with a poor one.
//
// The offset goes with each later call (the server bounds it: see
// functions/src/timeTracking.ts) and with a stop the device can only write
// as an offline Firestore batch, which reaches the server at some unknown
// later time, so the server cannot time it itself.
//
// Kept in memory only, and dropped once the wall clock has moved against
// the monotonic clock (a manual change or a network time correction): the
// old offset would then be wrong. A monotonic clock that paused during sleep
// also drops it, which only costs the correction until the next call; a
// timer started on this install keeps its own start offset for that case
// (deviceOffset in shared/timeTracking.ts).
import { deviceOffset, runningElapsed } from '../../../shared/timeTracking.ts';
import type { TimerStartClock, TimerV2 } from '../../../shared/timeTracking.ts';

type Measured = { offset: number; delay: number; anchor: number };
let measured: Measured | null = null;

// What a call sends: its send time on both clocks.
export type ClockProbe = { sentAt: number; sentMonotonic: number };
export function clockProbe(
  now = Date.now(),
  monotonic = performance.now(),
): ClockProbe {
  return { sentAt: now, sentMonotonic: monotonic };
}

// The clock fields of a call: its send time, this install, and this
// device's offset estimate, which the server uses within the bound the
// call's own send time gives it (functions/src/timeTracking.ts).
export function clockRequest(
  probe: ClockProbe,
  estimate: number | null,
): { sentAt: number; installId: string; clockOffset?: number } {
  return {
    sentAt: probe.sentAt,
    installId: installId(),
    ...(estimate === null ? {} : { clockOffset: estimate }),
  };
}

export function rememberClockSample(
  answer: unknown,
  probe: ClockProbe,
  now = Date.now(),
  monotonic = performance.now(),
): void {
  if (typeof answer !== "object" || answer === null || !("clock" in answer))
    return; // a server from before the clock reply
  const clock = answer.clock;
  if (
    typeof clock !== "object" ||
    clock === null ||
    !("receivedAt" in clock) ||
    !("repliedAt" in clock) ||
    !Number.isSafeInteger(clock.receivedAt) ||
    !Number.isSafeInteger(clock.repliedAt) ||
    (clock.repliedAt as number) < (clock.receivedAt as number)
  )
    throw new TypeError("Invalid server clock.");
  const receivedAt = clock.receivedAt as number,
    repliedAt = clock.repliedAt as number;
  const roundTrip = monotonic - probe.sentMonotonic;
  // Sub-millisecond monotonic time against whole server milliseconds can
  // leave a fast local call a fraction below zero.
  const delay = Math.max(0, roundTrip - (repliedAt - receivedAt));
  // `+ 0` turns the -0 Math.round gives a raw offset in [-0.5, 0) into 0:
  // Firestore stores -0 as a double, and the rules take only an int.
  const offset =
    Math.round(
      (receivedAt - probe.sentAt + (repliedAt - (probe.sentAt + roundTrip))) /
        2,
    ) + 0;
  // A wall clock that moved during the call makes the sample meaningless.
  if (Math.abs(now - probe.sentAt - roundTrip) > CLOCK_JUMP_MS) return;
  const kept = knownClockOffset(now, monotonic) === null ? null : measured;
  if (kept !== null && kept.delay <= delay) return;
  measured = { offset, delay, anchor: now - monotonic };
}

// The wall clock may drift this far from the monotonic one between a
// measurement and its use before the measurement is distrusted.
export const CLOCK_JUMP_MS = 5_000;

export function knownClockOffset(
  now = Date.now(),
  monotonic = performance.now(),
): number | null {
  if (measured === null) return null;
  if (Math.abs(now - monotonic - measured.anchor) > CLOCK_JUMP_MS) {
    measured = null;
    return null;
  }
  return measured.offset;
}

export function forgetClockOffset(): void {
  measured = null;
}

// This device's clock moved onto the server's by the last measurement, for
// comparing with a time the server stamped. Without a measurement it is the
// device's clock as it is.
export function serverNow(
  now = Date.now(),
  monotonic = performance.now(),
): number {
  return now + (knownClockOffset(now, monotonic) ?? 0);
}

// A stable id for this install of the app, so a timer it started can tell
// it is being stopped (or shown) on the same device: that device's start
// offset then holds for the stop too (deviceOffset). Losing it (cleared
// site data) only costs that reuse.
const INSTALL_KEY = "timerInstallId";
export function installId(storage: Storage = localStorage): string {
  const stored = storage.getItem(INSTALL_KEY);
  if (stored !== null) return stored;
  const created = crypto.randomUUID();
  storage.setItem(INSTALL_KEY, created);
  return created;
}

// When a book's running timer started, on this device's clock: its elapsed
// time on the server's clock (runningElapsed), counted back from now. A start the
// provider or another device stamped is otherwise off by the clocks'
// difference against a time this device stamps, like a lock-screen tap or
// the Live Activity counting up on the phone.
export function startOnThisDevice(
  book: { activeTimerClock: TimerStartClock | null },
  timer: TimerV2,
  now = Date.now(),
): number {
  const startClock = book.activeTimerClock;
  return now - runningElapsed(timer, startClock, now, deviceOffset(startClock, knownClockOffset(), installId()));
}
