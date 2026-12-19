import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimestampLike } from '../src/lib/interfaces/common.ts';
import type { ReadingUpdateView } from '../src/lib/interfaces/reading.ts';
import { libraryProfilePayload, statisticsDate, type ProfileBookView } from '../src/lib/utils/profilePayload.ts';
import {
  booksInReadingTime,
  deviceTimeZone,
  inReadingZone,
  isNewReadingZone,
  keepsTime,
  orderedZones,
  readingDayEndIn,
  readingZoneLedger,
  sessionsInReadingTime,
  wallClock,
  zoneAt,
  type ReadingZone,
} from '../src/lib/utils/readingZones.ts';
import { dayKeyOf, readingDayEnd, shiftedDay } from '../src/lib/utils/stats.ts';

// Instants are written in UTC and zones by name, so nothing here depends
// on where the test runs. Where the point is that the device's own clock
// must not matter, the test sets it: Node rereads TZ when it is assigned.
const DEVICES = ['America/Los_Angeles', 'Europe/Oslo', 'Europe/Helsinki', 'Asia/Tokyo', 'Pacific/Auckland', 'America/Nuuk', 'UTC'];
function onDevice<T>(timeZone: string, run: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

const at = (iso: string): number => new Date(iso).getTime();
const ts = (iso: string): TimestampLike => ({ toDate: () => new Date(iso) });
const fields = (date: Date): string => (
  `${dayKeyOf(date)} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
);
const readingDay = (iso: string, zones: readonly ReadingZone[]): string => (
  dayKeyOf(shiftedDay(inReadingZone(new Date(iso), zones)))
);

// Oslo, then California from March 2025, with a week in Norway that
// Christmas.
const ZONES: ReadingZone[] = [
  { since: at('2020-12-01T00:00:00Z'), timeZone: 'Europe/Oslo' },
  { since: at('2025-03-08T00:00:00Z'), timeZone: 'America/Los_Angeles' },
  { since: at('2025-12-21T12:00:00Z'), timeZone: 'Europe/Oslo' },
  { since: at('2025-12-30T12:00:00Z'), timeZone: 'America/Los_Angeles' },
];

test('the zone in effect is the last entry that had begun', () => {
  assert.equal(zoneAt([], at('2026-01-01T00:00:00Z')), null);
  assert.equal(zoneAt(ZONES, at('2019-01-01T00:00:00Z')), 'Europe/Oslo', 'before the first entry: all that is known');
  assert.equal(zoneAt(ZONES, at('2025-03-07T23:59:59Z')), 'Europe/Oslo');
  assert.equal(zoneAt(ZONES, at('2025-03-08T00:00:00Z')), 'America/Los_Angeles', 'an entry holds from its own instant');
  assert.equal(zoneAt(ZONES, at('2025-12-25T00:00:00Z')), 'Europe/Oslo');
  assert.equal(zoneAt(ZONES, at('2025-12-30T12:00:00Z')), 'America/Los_Angeles');
  assert.equal(zoneAt(ZONES, at('2030-01-01T00:00:00Z')), 'America/Los_Angeles');
  assert.equal(zoneAt(ZONES.slice(0, 1), at('2030-01-01T00:00:00Z')), 'Europe/Oslo');

  // Appended out of order by a device that was offline.
  const appended = [ZONES[0], ZONES[2], ZONES[3], ZONES[1]];
  assert.deepEqual(orderedZones(appended), ZONES);
  assert.deepEqual(appended[1], ZONES[2], 'the stored list is not reordered in place');
});

test('a write tells the list its zone only when the device\'s clock reads differently', () => {
  const christmas = at('2025-12-25T10:00:00Z');
  assert.equal(isNewReadingZone(ZONES, christmas, 'Europe/Oslo'), false);
  assert.equal(isNewReadingZone(ZONES, christmas, 'America/Los_Angeles'), true);
  assert.equal(isNewReadingZone(ZONES, at('2026-06-01T00:00:00Z'), 'America/Los_Angeles'), false);
  assert.equal(isNewReadingZone(ZONES, at('2026-06-01T00:00:00Z'), 'Europe/Oslo'), true);
  // A reader's first write.
  assert.equal(isNewReadingZone([], christmas, 'Europe/Oslo'), true);
  // Another name for the same clock is not news: a train to Stockholm,
  // or the two names browsers give India.
  assert.equal(isNewReadingZone(ZONES, christmas, 'Europe/Stockholm'), false);
  assert.equal(isNewReadingZone([{ since: 0, timeZone: 'Asia/Kolkata' }], christmas, 'Asia/Calcutta'), false);
  // Arizona keeps Denver's time in winter and not in summer: news only
  // once the clocks part.
  const denver: ReadingZone[] = [{ since: 0, timeZone: 'America/Denver' }];
  assert.equal(isNewReadingZone(denver, at('2026-01-15T18:00:00Z'), 'America/Phoenix'), false);
  assert.equal(isNewReadingZone(denver, at('2026-07-15T18:00:00Z'), 'America/Phoenix'), true);
  // Judged at the write's own instant, not at the end of the list.
  assert.equal(isNewReadingZone(ZONES, at('2025-01-01T00:00:00Z'), 'Europe/Oslo'), false);
});

test('a device that cannot name a zone it keeps time in tells the list nothing', () => {
  assert.equal(keepsTime('Europe/Oslo'), true);
  assert.equal(keepsTime('Etc/Unknown'), false);
  assert.equal(keepsTime('Mars/Olympus_Mons'), false);
  assert.equal(onDevice('Asia/Tokyo', deviceTimeZone), 'Asia/Tokyo');
  // Node reports no zone for a TZ it does not know, and Chrome's
  // placeholder for an undetectable one as it stands.
  assert.equal(onDevice('Nowhere/Land', deviceTimeZone), null);
  assert.equal(onDevice('Etc/Unknown', deviceTimeZone), null);
});

test('the write path records one entry for each change of clock, once the list is known', () => {
  const started = () => {
    const recorded: Array<{ uid: string; since: number; timeZone: string }> = [];
    return { recorded, ledger: readingZoneLedger((uid, entry) => recorded.push({ uid, ...entry })) };
  };
  const california: ReadingZone[] = [{ since: 0, timeZone: 'America/Los_Angeles' }];
  const noon = at('2026-12-19T12:00:00Z');

  // Before the list has loaded nothing is recorded, however many writes
  // are made; once it has, the news is the earliest of them, once.
  const cold = started();
  cold.ledger.note('reader', noon, 'Europe/Oslo');
  cold.ledger.note('reader', noon + 1_000, 'Europe/Oslo');
  cold.ledger.note('other', noon + 2_000, 'Europe/Oslo');
  assert.deepEqual(cold.recorded, []);
  cold.ledger.loaded('reader', california);
  assert.deepEqual(cold.recorded, [{ uid: 'reader', since: noon, timeZone: 'Europe/Oslo' }]);
  cold.ledger.loaded('reader', california);
  assert.equal(cold.recorded.length, 1, 'served once');
  // What waited turns out to be no news for a reader already there.
  cold.ledger.loaded('other', [{ since: 0, timeZone: 'Europe/Oslo' }]);
  assert.equal(cold.recorded.length, 1);

  // A reader with no list: the first write starts one.
  const first = started();
  first.ledger.loaded('reader', []);
  first.ledger.note('reader', noon, 'Europe/Oslo');
  assert.deepEqual(first.recorded, [{ uid: 'reader', since: noon, timeZone: 'Europe/Oslo' }]);

  // Known list: only a change of clock is recorded, and it counts as
  // known at once, before the listener has echoed it.
  const warm = started();
  warm.ledger.loaded('reader', california);
  warm.ledger.note('reader', noon, 'America/Los_Angeles');
  warm.ledger.note('reader', noon, null);
  assert.deepEqual(warm.recorded, []);
  warm.ledger.note('reader', noon + 1_000, 'Europe/Oslo');
  warm.ledger.note('reader', noon + 2_000, 'Europe/Oslo');
  assert.deepEqual(warm.recorded, [{ uid: 'reader', since: noon + 1_000, timeZone: 'Europe/Oslo' }]);
  // Each reader has a list of their own.
  warm.ledger.loaded('other', california);
  warm.ledger.note('other', noon + 2_000, 'Europe/Oslo');
  assert.equal(warm.recorded.length, 2);
  // The server refused the entry: the listener hands back the list
  // without it, and the next write tries again.
  warm.ledger.loaded('reader', california);
  warm.ledger.note('reader', noon + 3_000, 'Europe/Oslo');
  assert.deepEqual(warm.recorded.at(-1), { uid: 'reader', since: noon + 3_000, timeZone: 'Europe/Oslo' });
  // A backdated write is judged against the zone in effect then.
  warm.ledger.note('reader', noon + 500, 'America/Los_Angeles');
  assert.equal(warm.recorded.length, 3);

  // Once the listener stops, its list is no longer known: writes wait.
  warm.ledger.stopped('reader');
  warm.ledger.note('reader', noon + 4_000, 'Asia/Tokyo');
  assert.equal(warm.recorded.length, 3);
  // Two moves while waiting are two entries, in order; a device that
  // cannot name its zone adds none.
  warm.ledger.note('reader', noon + 5_000, null);
  warm.ledger.note('reader', noon + 6_000, 'Europe/Oslo');
  warm.ledger.loaded('reader', california);
  assert.deepEqual(warm.recorded.slice(3), [
    { uid: 'reader', since: noon + 4_000, timeZone: 'Asia/Tokyo' },
    { uid: 'reader', since: noon + 6_000, timeZone: 'Europe/Oslo' },
  ]);
});

test('a session is read on the clock of the place it was read in, on every device', () => {
  for (const device of DEVICES) {
    onDevice(device, () => {
      // Winter and summer time, both sides of the date line from UTC.
      assert.equal(fields(wallClock(new Date('2026-12-19T22:30:00Z'), 'America/Los_Angeles')), '2026-12-19 14:30', device);
      assert.equal(fields(wallClock(new Date('2026-12-19T22:30:00Z'), 'Europe/Oslo')), '2026-12-19 23:30', device);
      assert.equal(fields(wallClock(new Date('2026-07-01T05:00:00Z'), 'America/Los_Angeles')), '2026-06-30 22:00', device);
      assert.equal(fields(wallClock(new Date('2026-07-01T23:00:00Z'), 'Europe/Oslo')), '2026-07-02 01:00', device);
      assert.equal(wallClock(new Date('2026-07-01T23:00:00.789Z'), 'Europe/Oslo').getMilliseconds(), 789);
      assert.equal(wallClock(new Date('2026-07-01T23:00:00Z'), 'Europe/Oslo').getDay(), 4, 'Thursday there');

      // 01:30 at night in California belongs to the evening before; the
      // same instant is mid-morning in Oslo, on the day itself.
      assert.equal(readingDay('2026-07-02T08:30:00Z', ZONES), '2026-07-01', device);
      assert.equal(readingDay('2026-07-02T08:30:00Z', [ZONES[0]]), '2026-07-02', device);
      // The 03:00 boundary is the zone's own.
      assert.equal(readingDay('2026-07-02T09:59:59Z', ZONES), '2026-07-01', device);
      assert.equal(readingDay('2026-07-02T10:00:00Z', ZONES), '2026-07-02', device);
      // Each stretch on its own clock: Oslo in 2021, the Christmas visit,
      // and California on either side of it.
      assert.equal(readingDay('2021-05-10T22:30:00Z', ZONES), '2021-05-10', device);
      assert.equal(readingDay('2025-12-20T08:00:00Z', ZONES), '2025-12-19', device);
      assert.equal(readingDay('2025-12-24T08:00:00Z', ZONES), '2025-12-24', device);
      assert.equal(readingDay('2025-12-31T08:00:00Z', ZONES), '2025-12-30', device);
    });
  }

  // With no entries a session is read on the device's clock, as before.
  onDevice('Europe/Oslo', () => assert.equal(readingDay('2026-07-02T08:30:00Z', []), '2026-07-02'));
  onDevice('America/Los_Angeles', () => assert.equal(readingDay('2026-07-02T08:30:00Z', []), '2026-07-01'));
  const instant = new Date('2026-07-02T08:30:00Z');
  assert.equal(wallClock(instant, null), instant);
});

test('a time the device\'s own clock skips still lands on the right reading day', () => {
  // 02:30 in Oslo on 8 March 2026. California's clocks skip 02:00-03:00
  // that morning, so a device there cannot hold 02:30.
  const session = new Date('2026-03-08T01:30:00Z');
  for (const device of DEVICES) {
    onDevice(device, () => {
      assert.equal(dayKeyOf(shiftedDay(wallClock(session, 'Europe/Oslo'))), '2026-03-07', device);
      assert.equal(wallClock(session, 'Europe/Oslo').getDate(), 8, device);
    });
  }
  onDevice('Europe/Oslo', () => assert.equal(fields(wallClock(session, 'Europe/Oslo')), '2026-03-08 02:30'));
  onDevice('America/Los_Angeles', () => {
    assert.equal(fields(wallClock(session, 'Europe/Oslo')), '2026-03-08 01:59', 'the last instant before the skip');
  });
  // A Helsinki device loses 03:00-04:00 instead. 03:10 on Oslo's clock is
  // past the day boundary, so there the instant before the skip would be
  // the wrong day: past the skip is the right one.
  const afterBoundary = new Date('2026-03-29T01:10:00Z');
  for (const device of DEVICES) {
    onDevice(device, () => {
      assert.equal(dayKeyOf(shiftedDay(wallClock(afterBoundary, 'Europe/Oslo'))), '2026-03-29', device);
    });
  }
  onDevice('Europe/Oslo', () => assert.equal(fields(wallClock(afterBoundary, 'Europe/Oslo')), '2026-03-29 03:10'));
  onDevice('Europe/Helsinki', () => assert.equal(fields(wallClock(afterBoundary, 'Europe/Oslo')), '2026-03-29 04:10'));
});

test('the reading day ends at 03:00 on the clock of the zone in effect, at one instant everywhere', () => {
  const california = [ZONES[1]];
  for (const device of DEVICES) {
    onDevice(device, () => {
      // 07:00 on 19 December in California: the day ends at 03:00 PST on the 20th.
      assert.equal(readingDayEndIn(new Date('2026-12-19T15:00:00Z'), california).toISOString(), '2026-12-20T11:00:00.000Z', device);
      // 02:59 that night still belongs to the 18th.
      assert.equal(readingDayEndIn(new Date('2026-12-19T10:59:00Z'), california).toISOString(), '2026-12-19T11:00:00.000Z', device);
      assert.equal(readingDayEndIn(new Date('2026-12-19T11:00:00Z'), california).toISOString(), '2026-12-20T11:00:00.000Z', device);
      // The night the clocks go forward: 03:00 is daylight time already.
      assert.equal(readingDayEndIn(new Date('2026-03-07T20:00:00Z'), california).toISOString(), '2026-03-08T10:00:00.000Z', device);
      assert.equal(readingDayEndIn(new Date('2026-03-08T20:00:00Z'), california).toISOString(), '2026-03-09T10:00:00.000Z', device);
      // And back: 03:00 standard time, after 01:00-02:00 has run twice.
      assert.equal(readingDayEndIn(new Date('2026-10-31T20:00:00Z'), california).toISOString(), '2026-11-01T11:00:00.000Z', device);
      // The zone now in effect, not an earlier one.
      assert.equal(readingDayEndIn(new Date('2025-12-25T12:00:00Z'), ZONES).toISOString(), '2025-12-26T02:00:00.000Z', device);
      // The date the statistics are computed as of is that end, on the
      // same clock: the 20th.
      assert.equal(dayKeyOf(statisticsDate(california, new Date('2026-12-19T15:00:00Z'))), '2026-12-20', device);
    });
  }
  // Helsinki's clocks go from 04:00 back to 03:00: the day starts the
  // first time 03:00 is reached. And forward from 03:00 to 04:00: the day
  // starts at the jump.
  const helsinki: ReadingZone[] = [{ since: 0, timeZone: 'Europe/Helsinki' }];
  assert.equal(readingDayEndIn(new Date('2026-10-24T12:00:00Z'), helsinki).toISOString(), '2026-10-25T00:00:00.000Z');
  assert.equal(readingDayEndIn(new Date('2026-03-28T12:00:00Z'), helsinki).toISOString(), '2026-03-29T01:00:00.000Z');
  // Oslo's go from 03:00 back to 02:00, so 03:00 comes once, an hour late.
  assert.equal(readingDayEndIn(new Date('2026-10-24T12:00:00Z'), [ZONES[0]]).toISOString(), '2026-10-25T02:00:00.000Z');
  onDevice('Europe/Oslo', () => {
    const now = new Date('2026-12-19T15:00:00Z');
    assert.equal(readingDayEndIn(now, []).getTime(), readingDayEnd(now).getTime(), 'no entries: the device\'s own day');
    assert.equal(readingDayEndIn(now, []).toISOString(), '2026-12-20T02:00:00.000Z');
  });
});

test('the end of a reading day is the first instant of the next, all year, in every zone', () => {
  // Every hour of 2026, on the half hour, in zones that change their
  // clocks at midnight, at 02:00, at 03:00, across the boundary, and by
  // half an hour.
  const zones = ['America/Los_Angeles', 'Europe/Oslo', 'Europe/Helsinki', 'America/Havana', 'Pacific/Chatham', 'Australia/Lord_Howe'];
  onDevice('UTC', () => {
    for (const timeZone of zones) {
      const list: ReadingZone[] = [{ since: 0, timeZone }];
      let checked = 0;
      for (let instant = at('2026-01-01T00:30:00Z'); instant < at('2027-01-01T00:00:00Z'); instant += 60 * 60 * 1000) {
        const end = readingDayEndIn(new Date(instant), list).getTime();
        const day = readingDay(new Date(instant).toISOString(), list);
        assert.ok(end > instant && end - instant <= 25.5 * 60 * 60 * 1000, `${timeZone} ${new Date(instant).toISOString()}`);
        assert.equal(readingDay(new Date(end - 1).toISOString(), list), day, `${timeZone} before ${new Date(end).toISOString()}`);
        assert.notEqual(readingDay(new Date(end).toISOString(), list), day, `${timeZone} at ${new Date(end).toISOString()}`);
        checked += 1;
      }
      assert.equal(checked, 8760);
    }
  });
});

test('a device that loses the last hour of a day still reads the right reading day', () => {
  // Nuuk's clocks skip 23:00-24:00 on 28 March 2026. A reader in Tokyo:
  // 02:30 on the 29th belongs to the 28th, and so does 23:30 on the 28th.
  const tokyo: ReadingZone[] = [{ since: 0, timeZone: 'Asia/Tokyo' }];
  onDevice('America/Nuuk', () => {
    assert.equal(new Date(2026, 2, 28, 23, 30).getDate(), 29, 'the hour this device does not have');
    assert.equal(readingDay('2026-03-28T17:30:00Z', tokyo), '2026-03-28');
    assert.equal(readingDay('2026-03-28T14:30:00Z', tokyo), '2026-03-28');
    assert.equal(readingDay('2026-03-28T18:00:00Z', tokyo), '2026-03-29');
    // On its own clock too: 02:30 that night is still the 28th.
    assert.equal(dayKeyOf(shiftedDay(new Date(2026, 2, 29, 2, 30))), '2026-03-28');
    assert.equal(readingDayEnd(new Date(2026, 2, 29, 2, 30)).getTime(), new Date(2026, 2, 29, 3).getTime());
  });
});

const book = (id: string, createdAt: string, finishedAt: string | null): ProfileBookView => ({
  id,
  title: id,
  finished: finishedAt !== null,
  timeRead: 120,
  pagesRead: 200,
  pageCount: 200,
  authorIds: ['author-1'],
  createdAt: ts(createdAt),
  finishedAt: finishedAt === null ? null : ts(finishedAt),
});
const reading = (bookId: string, iso: string, pages: number, minutes: number): ReadingUpdateView => ({
  type: 'reading',
  book: { id: bookId },
  createdAt: ts(iso),
  pagesRead: pages,
  fromPage: 0,
  toPage: pages,
  timeRead: minutes,
});

// Finished at 23:30 on New Year's Eve in California: 2025 there, already
// 2026 in Oslo.
const BOOKS = [
  book('oslo-book', '2021-05-01T10:00:00Z', '2021-05-11T21:00:00Z'),
  book('new-year', '2025-11-01T04:00:00Z', '2026-01-01T07:30:00Z'),
  book('reading', '2026-06-01T04:00:00Z', null),
];
const SESSIONS = [
  reading('oslo-book', '2021-05-10T22:30:00Z', 40, 50),
  reading('oslo-book', '2021-05-11T21:00:00Z', 60, 70),
  reading('new-year', '2025-12-24T08:00:00Z', 20, 30),
  reading('new-year', '2026-01-01T07:30:00Z', 80, 90),
  reading('reading', '2026-07-02T08:30:00Z', 25, 35),
  reading('reading', '2026-07-03T05:00:00Z', 15, 20),
];
const NOW = new Date('2026-07-03T18:00:00Z');

test('the published statistics do not depend on the device that computes them', () => {
  const payloads = DEVICES.map((device) => onDevice(device, () => libraryProfilePayload(BOOKS, SESSIONS, [], ZONES, NOW)));
  const [first] = payloads;
  assert.ok(first);
  DEVICES.forEach((device, index) => assert.deepEqual(payloads[index], first, device));

  assert.deepEqual(first.days.map((day) => [day.day, day.pagesRead]), [
    ['2021-05-10', 40],
    ['2021-05-11', 60],
    ['2025-12-24', 20],
    ['2025-12-31', 80],
    // 01:30 at night on the 2nd and 22:00 on the 2nd, both in California:
    // the evening of the 1st, and the 2nd.
    ['2026-07-01', 25],
    ['2026-07-02', 15],
  ]);
  assert.deepEqual(first.years.map((year) => [year.year, year.count]), [[2025, 1], [2021, 1]]);
  assert.deepEqual(first.records?.superlatives.biggestDay, { day: '2025-12-31', pages: 80 });
  // Books a year: two finishes, measured from the first (23:00 on 11 May
  // 2021 on Oslo's clock) to the end of this reading day in California
  // (the 4th of July).
  const years = (Date.UTC(2026, 6, 4) - Date.UTC(2021, 4, 11, 23)) / (365 * 24 * 60 * 60 * 1000);
  assert.equal(first.stats.booksPerYear, Number((2 / years).toFixed(1)));
  // Momentum is measured between instants, up to 03:00 on the 4th there.
  const lifetimeDays = (at('2026-07-04T10:00:00Z') - at('2021-05-10T22:30:00Z')) / (24 * 60 * 60 * 1000);
  assert.equal(first.records?.momentum?.lifetimePagesPerDay, 240 / lifetimeDays);
  assert.equal(first.records?.momentum?.recentPagesPerDay, 40 / 30);

  // Before, the device's clock decided: the same library read in Oslo and
  // in California disagreed on four of its six days and on a finish year.
  const oslo = onDevice('Europe/Oslo', () => libraryProfilePayload(BOOKS, SESSIONS, [], [], NOW));
  const california = onDevice('America/Los_Angeles', () => libraryProfilePayload(BOOKS, SESSIONS, [], [], NOW));
  assert.deepEqual(oslo.days.map((day) => day.day), ['2021-05-10', '2021-05-11', '2025-12-24', '2026-01-01', '2026-07-02', '2026-07-03']);
  assert.deepEqual(california.days.map((day) => day.day), ['2021-05-10', '2021-05-11', '2025-12-23', '2025-12-31', '2026-07-01', '2026-07-02']);
  assert.deepEqual(oslo.years.map((year) => year.year), [2026, 2021]);
  assert.deepEqual(california.years.map((year) => year.year), [2025, 2021]);
});

test('books a year is measured on the reading clock, to the hour, on every device', () => {
  // One book, finished at 02:40 on 25 May in California. As of the end of
  // the reading day of 3 July there (the 4th), that is 39 days 21 hours 20
  // minutes: 9.1504 books a year, which an hour more rounds the other way.
  const california: ReadingZone[] = [{ since: 0, timeZone: 'America/Los_Angeles' }];
  const books = [book('one', '2026-05-01T04:00:00Z', '2026-05-25T09:40:00Z')];
  const days = (Date.UTC(2026, 6, 4) - Date.UTC(2026, 4, 25, 2, 40)) / (24 * 60 * 60 * 1000);
  assert.equal((365 / days).toFixed(2), '9.15');
  assert.equal((365 / (days + 1 / 24)).toFixed(1), '9.1');
  // Kiritimati is already on the 5th when that reading day ends.
  for (const device of [...DEVICES, 'Pacific/Kiritimati']) {
    const payload = onDevice(device, () => libraryProfilePayload(books, [], [], california, NOW));
    assert.equal(payload.stats.booksPerYear, 9.2, device);
  }
});

test('only the dates the statistics read by their fields are put on the reading clock', () => {
  onDevice('Asia/Tokyo', () => {
    const sessions = sessionsInReadingTime(SESSIONS, ZONES);
    assert.equal(sessions.length, SESSIONS.length);
    sessions.forEach((session, index) => {
      const { createdAt, ...rest } = session;
      const { createdAt: original, ...expected } = SESSIONS[index];
      assert.deepEqual(rest, expected);
      assert.notEqual(createdAt, original);
    });
    assert.equal(fields(sessions[4].createdAt.toDate()), '2026-07-02 01:30');
    // A fresh Date each time, like a Firestore Timestamp: the statistics
    // shift the ones they are handed.
    const first = sessions[4].createdAt.toDate();
    first.setHours(0);
    assert.equal(fields(sessions[4].createdAt.toDate()), '2026-07-02 01:30');

    const books = booksInReadingTime(BOOKS, ZONES);
    assert.equal(fields(books[1].createdAt.toDate()), '2025-10-31 21:00');
    assert.equal(fields(books[1].finishedAt!.toDate()), '2025-12-31 23:30');
    assert.equal(books[2].finishedAt, null);
    assert.deepEqual(books.map((entry) => [entry.id, entry.title, entry.pagesRead]), BOOKS.map((entry) => [entry.id, entry.title, entry.pagesRead]));

    // No entries: the very timestamps the library holds.
    assert.equal(sessionsInReadingTime(SESSIONS, [])[0].createdAt, SESSIONS[0].createdAt);
    assert.equal(booksInReadingTime(BOOKS, [])[1].finishedAt, BOOKS[1].finishedAt);
  });
});
