import type { TimestampLike } from '../interfaces/common.ts';
import { DAY_BOUNDARY_OFFSET_HOURS, readingDayEnd } from './stats.ts';

// Which clock a reading day is read on.
//
// A session belongs to the day it was read on, where it was read: late on
// the 14th in California stays the 14th when the heatmap is opened in
// Oslo. Until 2026-12 every statistic used the clock of whichever browser
// computed it, so a reader who travelled saw late-night sessions move to
// another day, and the published copy moved with the device that
// published it last.
//
// The reader's zones are a short list (users/{uid}/settings/readingZones):
// from `since` on, this time zone. The app adds an entry when a write that
// changes the statistics is made in a zone other than the one in effect
// (db.ts). Sessions are not stamped themselves: released clients decode
// session documents strictly and would refuse a new field.
//
// A reader with no entries is read on the device's clock, as before.

export interface ReadingZone {
  // Milliseconds since the epoch.
  since: number;
  // An IANA name, as Intl reports the device's.
  timeZone: string;
}

// Entries are appended as they are made, and a device that was offline can
// append one that began earlier than the last.
export function orderedZones(zones: readonly ReadingZone[]): ReadingZone[] {
  return [...zones].sort((a, b) => a.since - b.since);
}

// The zone in effect at an instant, from an ordered list: the last entry
// that had begun. An instant before the first entry is read on the first
// one's clock, which is all that is known about that time. null: no
// entries, so the device's clock.
export function zoneAt(zones: readonly ReadingZone[], at: number): string | null {
  let low = 0;
  let high = zones.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const zone = zones[middle];
    if (zone === undefined) throw new Error('A reading zone vanished from its list.');
    if (zone.since <= at) low = middle + 1;
    else high = middle;
  }
  const zone = zones[Math.max(low - 1, 0)];
  return zone === undefined ? null : zone.timeZone;
}

const formats = new Map<string, Intl.DateTimeFormat>();
const UTC_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_DAYS_PER_ZONE = 4096;
// Per-zone UTC day -> constant UTC offset in ms across [day*DAY, (day+1)*DAY),
// or null when the zone's offset changes within that UTC day (DST transition).
// Independent of the device's own TZ.
const dayOffsets = new Map<string, Map<number, number | null>>();

function formatFor(timeZone: string): Intl.DateTimeFormat {
  let format = formats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(timeZone, format);
  }
  return format;
}

// The zone's calendar and clock at an instant via Intl: [year, month (1-12),
// day, hour, minute, second].
function rawFieldsIn(at: number, timeZone: string): [number, number, number, number, number, number] {
  const format = formatFor(timeZone);
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = Number.NaN;
  let second = Number.NaN;
  for (const part of format.formatToParts(at)) {
    switch (part.type) {
      case 'year': year = Number(part.value); break;
      case 'month': month = Number(part.value); break;
      case 'day': day = Number(part.value); break;
      case 'hour': hour = Number(part.value); break;
      case 'minute': minute = Number(part.value); break;
      case 'second': second = Number(part.value); break;
    }
  }
  if (
    !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)
    || !Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)
  ) {
    throw new Error(`Incomplete date parts for ${timeZone}.`);
  }
  return [year, month, day, hour, minute, second];
}

function rawOffsetAt(at: number, timeZone: string): number {
  const [year, month, day, hour, minute, second] = rawFieldsIn(at, timeZone);
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(at / 1000) * 1000;
}

// Constant UTC offset in ms for the UTC day containing `at`, or null if the
// zone changes offset during that UTC day (or `at` is non-finite).
function constantDayOffset(at: number, timeZone: string): number | null {
  if (!Number.isFinite(at)) return null;
  const utcDay = Math.floor(at / UTC_DAY_MS);
  let cache = dayOffsets.get(timeZone);
  if (cache === undefined) {
    cache = new Map();
    dayOffsets.set(timeZone, cache);
  }
  const cached = cache.get(utcDay);
  if (cached !== undefined) return cached;
  const start = utcDay * UTC_DAY_MS;
  const startOffset = rawOffsetAt(start, timeZone);
  const endOffset = rawOffsetAt(start + UTC_DAY_MS, timeZone);
  const value = startOffset === endOffset ? startOffset : null;
  if (cache.size >= MAX_CACHED_DAYS_PER_ZONE) cache.clear();
  cache.set(utcDay, value);
  return value;
}

// The zone's calendar and clock at an instant: [year, month (1-12), day,
// hour, minute, second].
function fieldsIn(at: number, timeZone: string): [number, number, number, number, number, number] {
  const offset = constantDayOffset(at, timeZone);
  if (offset !== null) {
    const shifted = new Date(at + offset);
    return [
      shifted.getUTCFullYear(),
      shifted.getUTCMonth() + 1,
      shifted.getUTCDate(),
      shifted.getUTCHours(),
      shifted.getUTCMinutes(),
      shifted.getUTCSeconds(),
    ];
  }
  return rawFieldsIn(at, timeZone);
}

// The zone's clock at an instant, as a Date whose own fields (getFullYear
// to getMilliseconds, getDay) read as that clock. Every statistic already
// reads sessions through those fields, so handing it this Date moves it
// onto the zone's clock without another change. Not an instant: only its
// fields mean anything.
export function wallClock(at: Date, timeZone: string | null): Date {
  if (timeZone === null) return at;
  const epochMs = at.getTime();
  const offset = constantDayOffset(epochMs, timeZone);
  if (offset !== null && epochMs >= 0 && -at.getTimezoneOffset() * 60_000 === offset) {
    return new Date(epochMs);
  }
  const [year, month, day, hour, minute, second] = offset !== null
    ? (() => {
        const shifted = new Date(epochMs + offset);
        return [
          shifted.getUTCFullYear(),
          shifted.getUTCMonth() + 1,
          shifted.getUTCDate(),
          shifted.getUTCHours(),
          shifted.getUTCMinutes(),
          shifted.getUTCSeconds(),
        ] as const;
      })()
    : rawFieldsIn(epochMs, timeZone);
  const milliseconds = ((epochMs % 1000) + 1000) % 1000;
  const wall = new Date(year, month - 1, day, hour, minute, second, milliseconds);
  if (wall.getHours() === hour && wall.getMinutes() === minute) return wall;
  // This device's own clock skips that time: the hour it loses in spring,
  // on a date that zone does not share, and the Date above came out past
  // the skip. What must hold on every device is the reading day, which
  // turns on the day boundary: from the boundary on, past the skip is
  // still the same day; before it, the last instant before the skip is.
  // The hour then reads one off on this device.
  if (hour >= DAY_BOUNDARY_OFFSET_HOURS) return wall;
  return new Date(year, month - 1, day, hour, 0, 0, -1);
}

// The zone's offset from UTC at an instant, in milliseconds.
function offsetAt(at: number, timeZone: string): number {
  return constantDayOffset(at, timeZone) ?? rawOffsetAt(at, timeZone);
}

const HALF_DAY = 12 * 60 * 60 * 1000;

// The instant at which a zone's clock first shows a wall time, given as
// the UTC milliseconds of the same fields. Where the clock is set back
// and shows the time twice, the first of the two: the reading day starts
// when its boundary is first reached, as the sessions are bucketed. Where
// the clock skips the time, the instant of the skip: the first at which
// it shows a later one.
function instantOfWall(wall: number, timeZone: string): number {
  const near = wall - offsetAt(wall, timeZone);
  // The offsets on either side of any change close to the wall time.
  let low = near - HALF_DAY;
  let high = near + HALF_DAY;
  const before = offsetAt(low, timeZone);
  const after = offsetAt(high, timeZone);
  const shows = (offset: number): boolean => offsetAt(wall - offset, timeZone) === offset;
  if (shows(before)) return wall - before;
  if (shows(after)) return wall - after;
  // Skipped. The change is between the two, to the second.
  while (high - low > 1000) {
    const middle = low + Math.floor((high - low) / 2000) * 1000;
    if (offsetAt(middle, timeZone) === before) low = middle;
    else high = middle;
  }
  return high;
}

// When the reading day containing `now` ends, on the clock of the zone now
// in effect: 03:00 the next morning there. The same instant on every
// device, wherever its own clock is set.
export function readingDayEndIn(now: Date, zones: readonly ReadingZone[]): Date {
  const timeZone = zoneAt(zones, now.getTime());
  if (timeZone === null) return readingDayEnd(now);
  const [year, month, day, hour] = fieldsIn(now.getTime(), timeZone);
  const readingDay = new Date(Date.UTC(year, month - 1, day, hour - DAY_BOUNDARY_OFFSET_HOURS));
  const end = Date.UTC(
    readingDay.getUTCFullYear(),
    readingDay.getUTCMonth(),
    readingDay.getUTCDate(),
    24 + DAY_BOUNDARY_OFFSET_HOURS,
  );
  return new Date(instantOfWall(end, timeZone));
}

// An instant on the clock of the zone in effect at it.
export function inReadingZone(at: Date, zones: readonly ReadingZone[]): Date {
  return wallClock(at, zoneAt(zones, at.getTime()));
}

function stamp(at: TimestampLike, zones: readonly ReadingZone[]): TimestampLike {
  if (zones.length === 0) return at;
  const time = inReadingZone(at.toDate(), zones).getTime();
  return { toDate: () => new Date(time) };
}

// Mapped, not Omit: a union of session kinds stays a union.
export type InReadingTime<T> = { [K in keyof T]: K extends 'createdAt' ? TimestampLike : T[K] };

// Sessions with createdAt on the reading clock: what the calendar
// statistics read (days, weekdays, hours, months). Statistics that measure
// elapsed time (momentum) read the sessions as they are.
export function sessionsInReadingTime<T extends { createdAt: TimestampLike }>(
  sessions: readonly T[],
  zones: readonly ReadingZone[],
): Array<InReadingTime<T>> {
  if (zones.length === 0) return [...sessions] as Array<InReadingTime<T>>;
  // The assertion states what the spread does: T with one field replaced.
  return sessions.map((session) => (
    { ...session, createdAt: stamp(session.createdAt, zones) } as InReadingTime<T>
  ));
}

export type BookInReadingTime<T> = {
  [K in keyof T]: K extends 'createdAt' ? TimestampLike : K extends 'finishedAt' ? TimestampLike | null : T[K];
};

// Books with the dates the statistics read on the reading clock: a book
// finished late on New Year's Eve stays in its year.
export function booksInReadingTime<T extends { createdAt: TimestampLike; finishedAt: TimestampLike | null }>(
  books: readonly T[],
  zones: readonly ReadingZone[],
): Array<BookInReadingTime<T>> {
  if (zones.length === 0) return [...books] as Array<BookInReadingTime<T>>;
  return books.map((book) => ({
    ...book,
    createdAt: stamp(book.createdAt, zones),
    finishedAt: book.finishedAt === null ? null : stamp(book.finishedAt, zones),
  } as BookInReadingTime<T>));
}

// Whether this device can keep time in a zone. Intl has no way to ask but
// to try: constructing a formatter for a name it does not know throws.
export function keepsTime(timeZone: string): boolean {
  try {
    fieldsIn(0, timeZone);
    return true;
  } catch {
    return false;
  }
}

// The zone this device is in, or null where it cannot say: some browsers
// report none, or a placeholder no clock can be read in. Such a device
// tells the list nothing, and its sessions are read in the zone in effect.
export function deviceTimeZone(): string | null {
  const timeZone: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone !== undefined && keepsTime(timeZone) ? timeZone : null;
}

// Whether a write made at `at` on a device in `timeZone` tells the list
// something new: the device's clock reads differently from the clock of
// the zone in effect. Compared by what the clocks show, not by name: one
// zone goes by several names (Asia/Kolkata and Asia/Calcutta, depending on
// the browser), and two zones that agree now read the write's own session
// alike. Should they part ways later, the next write notices.
export function isNewReadingZone(known: readonly ReadingZone[], at: number, timeZone: string): boolean {
  const current = zoneAt(known, at);
  return current === null
    || (current !== timeZone && fieldsIn(at, current).join() !== fieldsIn(at, timeZone).join());
}

// The write path's view of each reader's list: which zones are known, and
// which entries to add. A write tells it where and when it was made
// (note); the list's listener tells it what the server holds (loaded).
//
// A note made before the list has loaded waits for it: recording blind
// would add an entry on every such write. An entry is counted as known
// from the moment it is recorded, so two writes in one moment add one,
// and so do any number that waited.
export function readingZoneLedger(record: (uid: string, entry: ReadingZone) => void) {
  const known = new Map<string, ReadingZone[]>();
  const waiting = new Map<string, ReadingZone[]>();
  const decide = (uid: string, list: readonly ReadingZone[], entry: ReadingZone): void => {
    if (!isNewReadingZone(list, entry.since, entry.timeZone)) return;
    known.set(uid, orderedZones([...list, entry]));
    record(uid, entry);
  };
  return {
    note(uid: string, at: number, timeZone: string | null): void {
      if (timeZone === null) return;
      const entry = { since: at, timeZone };
      const list = known.get(uid);
      if (list !== undefined) {
        decide(uid, list, entry);
        return;
      }
      waiting.set(uid, [...(waiting.get(uid) ?? []), entry]);
    },
    loaded(uid: string, zones: ReadingZone[]): void {
      known.set(uid, zones);
      const held = waiting.get(uid) ?? [];
      waiting.delete(uid);
      for (const entry of held) decide(uid, known.get(uid) ?? zones, entry);
    },
    // The listener stopped: what it last delivered is no longer the list.
    stopped(uid: string): void {
      known.delete(uid);
    },
  };
}
