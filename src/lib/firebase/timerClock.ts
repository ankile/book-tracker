import { decodeClockOffset } from "../../../shared/timeTracking.ts";

// The accept callable measures this device's clock against the server's on
// every call that sends its device time (sentAt) and answers with the
// offset. A stop the device can only write as an offline Firestore batch
// reaches the server at some unknown later time, so the server cannot time
// it; the batch carries the offset last measured here instead.
//
// Kept in memory only, and dropped once the wall clock has moved against
// the monotonic clock (a manual change or a network time correction): the
// old offset would then be wrong. A monotonic clock that paused during sleep
// also drops it, which only costs the correction until the next call.
type Measured = { offset: number; anchor: number };
let measured: Measured | null = null;

export function rememberClockOffset(
  answer: unknown,
  now = Date.now(),
  monotonic = performance.now(),
): void {
  if (typeof answer !== "object" || answer === null || !("clockOffset" in answer))
    return; // a server from before the offset
  const offset = decodeClockOffset(answer.clockOffset);
  measured = offset === null ? null : { offset, anchor: now - monotonic };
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
