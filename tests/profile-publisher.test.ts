import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Author } from '../src/lib/interfaces/author.ts';
import type { TimestampLike } from '../src/lib/interfaces/common.ts';
import type { ProfilePayload } from '../src/lib/interfaces/profile.ts';
import type { ReadingUpdateView } from '../src/lib/interfaces/reading.ts';
import { wallClock, type ReadingZone } from '../src/lib/utils/readingZones.ts';
import { libraryProfilePayload, momentumOn, sessionsOfBooks, type ProfileBookView } from '../src/lib/utils/profilePayload.ts';
import {
  CONFIRM_TIMEOUT_MS,
  SETTLE_MS,
  createProfilePublisher,
  wholeSnapshots,
  type ProfileInputs,
  type PublishedProfile,
} from '../src/lib/utils/profilePublisher.ts';
import {
  clearProfileStale,
  forgetProfileStaleMarks,
  holdProfilePublishing,
  markProfileStale,
  markProfileStaleDaily,
  markProfileStaleForZones,
  onProfileChangeLanded,
  onProfilePublishingReleased,
  profileChangeLanded,
  profilePublishingHeld,
  profileStaleMark,
} from '../src/lib/utils/profileStale.ts';
import { profilePayloadEqual, profilePayloadKey, profileSyncStep, readingDayEnd } from '../src/lib/utils/stats.ts';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Firestore stand-ins: the statistics read toDate() and the book's id.
const ts = (iso: string): TimestampLike => ({ toDate: () => new Date(iso) });
const book = (id: string, finishedAt: string | null): ProfileBookView => ({
  id,
  title: id,
  finished: finishedAt !== null,
  timeRead: 120,
  pagesRead: 200,
  pageCount: 200,
  authorIds: ['author-1'],
  createdAt: ts('2026-01-01T12:00:00'),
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

const BOOKS = [book('a', '2026-01-08T12:00:00'), book('b', null)];
const SESSIONS = [
  reading('a', '2026-01-05T20:00:00', 30, 60),
  reading('a', '2026-01-06T21:00:00', 40, 45),
  reading('b', '2026-03-10T08:00:00', 25, 30),
];
const AUTHORS: Author[] = [];
// No entries: days are read on this machine's clock, like the fixtures'
// times. tests/reading-zones.test.ts covers the zones themselves.
const NO_ZONES: ReadingZone[] = [];
const NOON = new Date('2026-03-12T12:00:00');
// One zone at least twelve hours from this machine's, whichever that is:
// the evening sessions, or the morning one, then fall on another day.
const hoursFrom = (timeZone: string) => (wallClock(NOON, timeZone).getTime() - NOON.getTime()) / 3_600_000;
const FAR_ZONE: ReadingZone[] = [{
  since: 0,
  timeZone: Math.abs(hoursFrom('Pacific/Kiritimati')) >= 12 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago',
}];

const profileOf = (payload: ProfilePayload): PublishedProfile => ({
  username: 'reader',
  ...payload,
});

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test('statistics that depend on the date are the same all reading day, and count today', () => {
  // The reading day runs from 03:00 to 03:00.
  const end = readingDayEnd(new Date('2026-03-12T12:00:00'));
  assert.equal(end.getTime(), new Date('2026-03-13T03:00:00').getTime());
  assert.equal(readingDayEnd(new Date('2026-03-12T03:00:00')).getTime(), end.getTime());
  assert.equal(readingDayEnd(new Date('2026-03-13T02:59:59')).getTime(), end.getTime());
  assert.equal(readingDayEnd(new Date('2026-03-13T03:00:00')).getTime(), new Date('2026-03-14T03:00:00').getTime());
  assert.equal(readingDayEnd(new Date('2026-03-12T02:59:59')).getTime(), new Date('2026-03-12T03:00:00').getTime());

  // Two devices, hours apart on one day, publish one momentum: this is
  // what had two open devices rewriting the profile at each other.
  const morning = momentumOn(SESSIONS, NO_ZONES, new Date('2026-03-12T08:00:00.123'));
  const night = momentumOn(SESSIONS, NO_ZONES, new Date('2026-03-13T01:30:00.456'));
  assert.deepEqual(morning, night);
  assert.notDeepEqual(momentumOn(SESSIONS, NO_ZONES, new Date('2026-03-13T08:00:00')), morning, 'the next day moves it');

  // A session logged an hour ago is inside the window.
  const today = [...SESSIONS, reading('b', '2026-03-12T11:00:00', 300, 60)];
  const before = momentumOn(SESSIONS, NO_ZONES, NOON);
  const after = momentumOn(today, NO_ZONES, NOON);
  assert.ok(before !== null && after !== null);
  assert.equal(after.recentPagesPerDay - before.recentPagesPerDay, 300 / 30);
});

test('the publisher and /me build the published statistics from the same pieces', () => {
  const payload = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON);
  assert.deepEqual(payload.days.map((day) => [day.day, day.pagesRead, day.timeRead, day.sessions]), [
    ['2026-01-05', 30, 60, 1],
    ['2026-01-06', 40, 45, 1],
    ['2026-03-10', 25, 30, 1],
  ]);
  assert.equal(payload.stats.totalBooks, 2);
  assert.equal(payload.stats.finishedBooks, 1);
  assert.equal(payload.stats.authors, 1);
  assert.deepEqual(payload.years.map((year) => [year.year, year.count]), [[2026, 1]]);
  assert.deepEqual(payload.records?.momentum, momentumOn(SESSIONS, NO_ZONES, NOON));
  assert.deepEqual(payload.records?.superlatives.biggestDay, { day: '2026-01-06', pages: 40 });
  assert.deepEqual(payload.records?.superlatives.longestSession, { minutes: 60 }, 'no title, no date');
  assert.equal(libraryProfilePayload(BOOKS, [], AUTHORS, NO_ZONES, NOON).records, null);

  // Books a year is dated like momentum, by the end of the reading day
  // (13 March, 63.5 days after the first finish), not by the clock: 5.8 as
  // of that noon's own midnight, and about 1 on the day this was written.
  assert.equal(payload.stats.booksPerYear, 5.7);
  // So the whole payload is the same at any hour of the reading day, past
  // midnight too, and a second look writes nothing.
  assert.deepEqual(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, new Date('2026-03-12T03:00:00')), payload);
  assert.deepEqual(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, new Date('2026-03-13T02:59:00')), payload);
  assert.ok(profilePayloadEqual(profileOf(payload), libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, new Date('2026-03-12T23:00:00'))));

  // A deleted book's sessions are out of every statistic at once, before
  // the server removes them: the pass does not have to outlive that.
  const kept = [BOOKS[0]];
  assert.deepEqual(sessionsOfBooks(SESSIONS, kept), SESSIONS.slice(0, 2));
  assert.deepEqual(sessionsOfBooks(SESSIONS, []), []);
  const deleted = libraryProfilePayload(kept, SESSIONS, AUTHORS, NO_ZONES, NOON);
  assert.deepEqual(deleted, libraryProfilePayload(kept, SESSIONS.slice(0, 2), AUTHORS, NO_ZONES, NOON));
  assert.deepEqual(deleted.days.map((day) => day.day), ['2026-01-05', '2026-01-06']);
  assert.notDeepEqual(deleted.records?.momentum, payload.records?.momentum);

  const me = source('src/routes/me/+page.svelte');
  assert.match(me, /const libraryBooks = \$derived\(analyticsBooksOf\(allBooks \?\? \[\], authorList\)\);\s*const analyticsBooks = \$derived\(booksInReadingTime\(libraryBooks, zones\)\);/);
  assert.match(me, /const librarySessions = \$derived\(sessionsOfBooks\(allSessions \?\? \[\], allBooks \?\? \[\]\)\);/);
  // Days, weekdays, hours and months are read on the reading clock;
  // momentum measures elapsed time and reads the sessions as they are.
  assert.match(me, /const readingSessions = \$derived\(sessionsInReadingTime\(librarySessions, zones\)\);/);
  assert.match(me, /const sessionDays = \$derived\(aggregateSessionsByDay\(readingSessions\)\);/);
  assert.match(me, /const timelines = \$derived\(buildBookTimelines\(readingSessions\)\);/);
  assert.match(me, /const months = \$derived\(monthlyAggregates\(readingSessions\)\);/);
  assert.match(me, /const momentum = \$derived\(momentumOn\(librarySessions, zones, new Date\(\)\)\);/);
  assert.match(me, /const superlatives = \$derived\(computeSuperlatives\(readingSessions, analyticsBooks, timelines\)\);/);
  assert.match(me, /const profileRecords = \$derived\(publishedRecords\(momentum, superlatives\)\);/);
  assert.match(me, /return buildProfilePayload\(books, sessionDays, profileRecords, statisticsDate\(zones, new Date\(\)\)\);/);
  assert.match(me, /const stats = \$derived\(computeStats\(analyticsBooks, statisticsDate\(zones, new Date\(\)\)\)\);/);
  // The sections read the same clock, and the heatmap's today with them.
  for (const section of ['SpeedSection', 'ClockSection']) {
    assert.match(me, new RegExp(`<${section} sessions=\\{readingSessions\\}`));
  }
  assert.match(me, /const readingClock = \$derived\(\(\) => inReadingZone\(new Date\(\), zones\)\);/);
  assert.match(me, /<ReadingHeatmap days=\{sessionDays\} clock=\{readingClock\} \/>/);
  // How long ago and how soon are elapsed time, measured between instants
  // as they are; only the days a finished book took are counted on the
  // reading clock.
  assert.match(me, /const elapsedTimelines = \$derived\(buildBookTimelines\(librarySessions\)\);/);
  assert.match(me, /<ProgressSection sessions=\{librarySessions\} books=\{libraryBooks\} timelines=\{elapsedTimelines\} calendar=\{timelines\} \/>/);
  const progress = source('src/lib/components/ProgressSection.svelte');
  assert.match(progress, /const projections = \$derived\(projectedFinishes\(books, timelines, sessions, now\)\);/);
  assert.match(progress, /dustyShelf\(books, timelines, now\)/);
  assert.match(progress, /const finishSummary = \$derived\(daysToFinishSummary\(books, calendar\)\);/);
  assert.match(progress, /void sessions;\s*return new Date\(\);/);
  // The heatmap takes "now" from the clock it is handed, and from the
  // device only when handed none (the public profile page).
  const heatmap = source('src/lib/components/ReadingHeatmap.svelte');
  assert.match(heatmap, /let \{ days = \[\], clock = \(\) => new Date\(\) \}/);
  assert.match(heatmap, /const today = clock\(\);\s*const endDate = new Date\(today\.getFullYear\(\), today\.getMonth\(\), today\.getDate\(\)\);/);
  assert.match(heatmap, /const now = clock\(\);\s*now\.setHours\(now\.getHours\(\) - DAY_BOUNDARY_OFFSET_HOURS\);/);
  assert.equal(heatmap.split('new Date()').length - 1, 1, 'only the default clock reads the device');
  assert.match(me, /formatDateRange\(stats\.firstFinishedAt, inReadingZone\(new Date\(\), zones\)\)/);
  // The finished list reads a finish date on the same clock: its years
  // are the years /me counts.
  const finishedPage = source('src/routes/finished/+page.svelte');
  assert.match(finishedPage, /Database\.getReadingZones\(userId\)\.subscribe\(\(zones\) => \(readingZones = zones \?\? \[\]\)\);/);
  assert.match(finishedPage, /const finishedYearOf = \(book: Book\) => inReadingZone\(finishedDateOf\(book\), readingZones\)\.getFullYear\(\);/);
  assert.match(finishedPage, /new Set\(allBooks\.map\(finishedYearOf\)\)/);
  assert.match(finishedPage, /searchedBooks\.filter\(\(book\) => finishedYearOf\(book\) === parseInt\(filterYear\)\)/);
  assert.match(finishedPage, /<BookList finished=\{true\} userId=\{\$user\.uid\} books=\{sortedBooks\} zones=\{readingZones\}>/);
  assert.equal(finishedPage.split('.getFullYear()').length - 1, 1);
  assert.match(source('src/lib/components/BookList.svelte'), /\{inReadingZone\(finishedDateOf\(book\), zones\)\.toLocaleDateString\(/);
  // The page waits for the zones like the rest of the library, and saves
  // only what a confirmed list bucketed.
  assert.match(me, /if \(userId\) return Database\.getReadingZones\(userId\)\.subscribe\(\(zones\) => \(readingZones = zones\)\);/);
  assert.match(me, /const zones = \$derived\(readingZones \?\? \[\]\);/);
  assert.equal(me.split('authorList === undefined || readingZones === undefined').length - 1, 4, 'every gate on the library');
  assert.match(me, /profileInputsConfirmed\(\[booksState, sessionsState, authorsState, zonesState, profileState\]\)/);
  assert.equal(me.split('librarySessions').length - 1, 5, 'defined, put on the reading clock, momentum, and the two elapsed-time uses');
  // Every statistic /me publishes goes through that one function, and
  // nothing on the page reads the unfiltered history.
  assert.equal(me.split('buildProfilePayload(').length - 1, 1);
  assert.equal(me.split('statisticsOf(').length - 1, 4);
  assert.equal(me.split('allSessions ?? []').length - 1, 1);
});

test('a device writes only statistics that changed since it last saw them published', () => {
  const mine = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON);
  // Another device's view of the same library: a day later, say, or in
  // another time zone.
  const theirs = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, new Date('2026-03-14T12:00:00'));
  assert.notEqual(profilePayloadKey(mine), profilePayloadKey(theirs));

  // Nothing known yet and the copy differs: write.
  assert.deepEqual(profileSyncStep(profileOf(theirs), mine, null), { write: true, settled: null });
  // In step: nothing to write, and these statistics are remembered.
  const inStep = profileSyncStep(profileOf(mine), mine, null);
  assert.deepEqual(inStep, { write: false, settled: profilePayloadKey(mine) });
  // The other device then writes its view. Mine has not changed: leave it.
  assert.deepEqual(profileSyncStep(profileOf(theirs), mine, inStep.settled), { write: false, settled: inStep.settled });
  // A session I log changes mine: write.
  const more = libraryProfilePayload(BOOKS, [...SESSIONS, reading('b', '2026-03-12T09:00:00', 10, 10)], AUTHORS, NO_ZONES, NOON);
  assert.equal(profileSyncStep(profileOf(theirs), more, inStep.settled).write, true);

  // Two devices open on one profile, each answering the other's write:
  // before, this never ended (seven 438 KB writes in 44 seconds).
  let published = profileOf(mine);
  const devices = [{ payload: mine, settled: null as string | null }, { payload: theirs, settled: null as string | null }];
  let writes = 0;
  for (let round = 0; round < 10; round += 1) {
    for (const device of devices) {
      const step = profileSyncStep(published, device.payload, device.settled);
      device.settled = step.settled;
      if (!step.write) continue;
      published = profileOf(device.payload);
      device.settled = profilePayloadKey(device.payload);
      writes += 1;
    }
  }
  assert.equal(writes, 1, 'the second device writes its view once, and the first lets it stand');

  const me = source('src/routes/me/+page.svelte');
  const effect = me.slice(me.indexOf('let settledPayload: string | null = null;'));
  assert.match(effect, /const step = profileSyncStep\(myProfile, payload, settledPayload\);\s*settledPayload = step\.settled;\s*if \(!step\.write\) return;/);
  // A refused write leaves the mark: its optimistic echo already read as
  // in step, so nothing else would try it again.
  assert.match(effect, /const uid = userId;\s*void persistProfileWithFeedback\(\)\.then\(\(saved\) => \{\s*if \(saved\) settledPayload = key;[\s\S]{0,300}else markProfileStale\(uid\);\s*\}\);/);
});

test('the stale mark survives until a publish that covered it, per account', () => {
  const store = storage();
  assert.equal(profileStaleMark('owner', store), null);
  markProfileStale('owner', store);
  const first = profileStaleMark('owner', store);
  assert.ok(first);
  assert.equal(profileStaleMark('someone-else', store), null);

  // A change made while a publish was running is not covered by it.
  markProfileStale('owner', store);
  const second = profileStaleMark('owner', store);
  assert.notEqual(second, first);
  clearProfileStale('owner', first, store);
  assert.equal(profileStaleMark('owner', store), second);
  clearProfileStale('owner', second!, store);
  assert.equal(profileStaleMark('owner', store), null);

  // The first use of each reading day leaves a mark with no write behind
  // it; later the same day it does not, published or not.
  markProfileStaleDaily('owner', '2026-03-13T03:00', store);
  const daily = profileStaleMark('owner', store);
  assert.ok(daily);
  assert.equal(profileStaleMark('someone-else', store), null);
  markProfileStaleDaily('owner', '2026-03-13T03:00', store);
  assert.equal(profileStaleMark('owner', store), daily);
  clearProfileStale('owner', daily, store);
  markProfileStaleDaily('owner', '2026-03-13T03:00', store);
  assert.equal(profileStaleMark('owner', store), null);
  markProfileStaleDaily('owner', '2026-03-14T03:00', store);
  assert.ok(profileStaleMark('owner', store));
  markProfileStaleDaily('someone-else', '2026-03-14T03:00', store);
  assert.ok(profileStaleMark('someone-else', store));

  // So does a zone list this device has not marked for: the first one it
  // sees (an empty one too), and each change after. The same list again
  // does not, published or not.
  clearProfileStale('owner', profileStaleMark('owner', store)!, store);
  assert.equal(markProfileStaleForZones('owner', '[]', store), true);
  const zoned = profileStaleMark('owner', store);
  assert.ok(zoned);
  assert.equal(markProfileStaleForZones('owner', '[]', store), false);
  assert.equal(profileStaleMark('owner', store), zoned);
  clearProfileStale('owner', zoned, store);
  assert.equal(markProfileStaleForZones('owner', '[]', store), false);
  assert.equal(profileStaleMark('owner', store), null);
  assert.equal(markProfileStaleForZones('owner', '[{"since":0,"timeZone":"Europe/Oslo"}]', store), true);
  assert.ok(profileStaleMark('owner', store));
  assert.equal(markProfileStaleForZones('someone-else', '[]', store), true);

  // Sign-out forgets every account's mark, day and zones, and nothing
  // else: the next sign-in is a first use again.
  store.setItem('togglStuckReported:owner', '1');
  assert.equal(store.values.size, 7);
  forgetProfileStaleMarks(store);
  assert.deepEqual([...store.values.keys()], ['togglStuckReported:owner']);
  markProfileStaleDaily('owner', '2026-03-14T03:00', store);
  assert.ok(profileStaleMark('owner', store));
  assert.equal(markProfileStaleForZones('owner', '[]', store), true);
  assert.match(source('src/lib/firebase/db.ts'), /export async function clearLocalData\(\)[\s\S]{0,400}forgetProfileStaleMarks\(\);/);
});

test('landed changes and the /me hold reach their listeners', () => {
  const landed: string[] = [];
  const stopLanded = onProfileChangeLanded((uid) => landed.push(uid));
  profileChangeLanded('owner');
  stopLanded();
  profileChangeLanded('owner');
  assert.deepEqual(landed, ['owner']);

  let released = 0;
  const stopReleased = onProfilePublishingReleased(() => { released += 1; });
  assert.equal(profilePublishingHeld(), false);
  const first = holdProfilePublishing();
  const second = holdProfilePublishing();
  assert.equal(profilePublishingHeld(), true);
  first();
  first();
  assert.equal(profilePublishingHeld(), true, 'releasing twice does not release the other hold');
  assert.equal(released, 0);
  second();
  assert.equal(profilePublishingHeld(), false);
  assert.equal(released, 1);
  stopReleased();
});

test('a snapshot that lands in pieces is delivered once, whole', async () => {
  let emit: (value: string) => void = () => {};
  let subscribed = 0;
  const subscribe = (run: (value: string) => void) => {
    subscribed += 1;
    emit = run;
    return () => { subscribed -= 1; };
  };
  const seen: string[] = [];
  const stop = wholeSnapshots(subscribe, (value) => seen.push(value));
  // The state says "confirmed" a step before the data it confirms is set.
  emit('confirmed, old books');
  emit('confirmed, new books');
  assert.deepEqual(seen, [], 'nothing is passed on mid-snapshot');
  await Promise.resolve();
  assert.deepEqual(seen, ['confirmed, new books']);

  emit('next snapshot');
  await Promise.resolve();
  assert.deepEqual(seen, ['confirmed, new books', 'next snapshot']);

  // Stopped between a delivery and its turn: nothing arrives afterwards.
  emit('after stop');
  stop();
  await Promise.resolve();
  assert.equal(seen.length, 2);
  assert.equal(subscribed, 0);
  // The library's listeners deliver one write a task apart, so the app
  // gathers them for longer than a microtask.
  assert.match(source('src/lib/profile-publish.ts'), /watch: \(listener\) => wholeSnapshots\(inputs\.subscribe, listener, \(run\) => \{\s*setTimeout\(run, GATHER_MS\);\s*\}\),/);
});

function harness(initial: Partial<ProfileInputs> & { profileConfirmed?: boolean } = {}) {
  const state = {
    mark: 'mark-1' as string | null,
    held: false,
    cleared: [] as string[],
    published: [] as Array<{ username: string; payload: ProfilePayload }>,
    watchers: 0,
    profileWatchers: 0,
    profileSubscriptions: 0,
    subscriptions: 0,
    timers: [] as Array<{ run: () => void; ms: number; live: boolean }>,
    settle: [] as Array<{ resolve: () => void; reject: (error: Error) => void }>,
    now: NOON,
  };
  let listener: ((inputs: ProfileInputs) => void) | null = null;
  let profileListener: ((profile: PublishedProfile | null | undefined, confirmed: boolean) => void) | null = null;
  // The profile's own listener confirms separately from the library's.
  let profileConfirmed = initial.profileConfirmed;
  let inputs: ProfileInputs = {
    books: BOOKS,
    sessions: SESSIONS,
    authors: AUTHORS,
    zones: NO_ZONES,
    profile: profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NO_ZONES, NOON)),
    confirmed: true,
    ...initial,
  };
  const publisher = createProfilePublisher({
    mark: () => state.mark,
    clear: (covered) => {
      state.cleared.push(covered);
      if (state.mark === covered) state.mark = null;
    },
    held: () => state.held,
    watchProfile: (next) => {
      state.profileWatchers += 1;
      state.profileSubscriptions += 1;
      profileListener = next;
      next(inputs.profile, profileConfirmed ?? inputs.confirmed);
      return () => {
        state.profileWatchers -= 1;
        profileListener = null;
      };
    },
    watch: (next) => {
      state.watchers += 1;
      state.subscriptions += 1;
      listener = next;
      next(inputs);
      return () => {
        state.watchers -= 1;
        listener = null;
      };
    },
    publish: (username, payload) => new Promise<void>((resolve, reject) => {
      state.published.push({ username, payload });
      state.settle.push({ resolve, reject });
    }),
    now: () => state.now,
    setTimer: (run, ms) => {
      const timer = { run, ms, live: true };
      state.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { (timer as { live: boolean }).live = false; },
  });
  return {
    state,
    publisher,
    emit(change: Partial<ProfileInputs> & { profileConfirmed?: boolean }) {
      if (change.profileConfirmed !== undefined) profileConfirmed = change.profileConfirmed;
      inputs = { ...inputs, ...change };
      profileListener?.(inputs.profile, profileConfirmed ?? inputs.confirmed);
      listener?.(inputs);
    },
    // The one timer still armed.
    timer() {
      const live = state.timers.filter((timer) => timer.live);
      assert.equal(live.length, 1, 'one timer armed');
      return live[0];
    },
    fire() {
      const timer = this.timer();
      timer.live = false;
      timer.run();
    },
    // Let the publish promise's handlers run.
    async acknowledge(index = state.settle.length - 1) {
      state.settle[index].resolve();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('with no mark, or while /me is open, the publisher opens no listener', () => {
  const clean = harness();
  clean.state.mark = null;
  clean.publisher.request();
  assert.equal(clean.state.watchers + clean.state.profileWatchers, 0);
  assert.equal(clean.state.timers.length, 0);

  const held = harness();
  held.state.held = true;
  held.publisher.request();
  assert.equal(held.state.subscriptions + held.state.profileSubscriptions, 0, 'not even for a moment: subscribing starts the listeners');
  assert.equal(held.state.mark, 'mark-1', 'the mark waits for /me to close');
});

test('a marked library is published once the server confirms it, and the mark is taken away', async () => {
  const run = harness({ confirmed: false });
  run.publisher.request();
  assert.equal(run.state.profileWatchers, 1);
  assert.equal(run.state.subscriptions, 0, 'the library waits for a confirmed profile');
  assert.equal(run.timer().ms, CONFIRM_TIMEOUT_MS);
  // A cached library is not published, however long it is watched.
  run.emit({ sessions: [...SESSIONS] });
  assert.equal(run.state.published.length, 0);

  // Nor one whose profile is confirmed while its books or sessions are not.
  run.emit({ profileConfirmed: true });
  assert.equal(run.state.subscriptions, 1);
  assert.equal(run.state.published.length, 0);
  // Nor while the profile listener is restarting.
  const profile = profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NO_ZONES, NOON));
  run.emit({ confirmed: true, profile: undefined });
  assert.equal(run.state.published.length, 0);

  // Nor before the reader's zones have loaded: without them the days
  // would be read on this device's clock.
  run.emit({ profile, zones: undefined });
  assert.equal(run.state.published.length, 0);
  assert.equal(run.timer().ms, CONFIRM_TIMEOUT_MS, 'still waiting on the first whole look');

  run.emit({ zones: FAR_ZONE });
  assert.equal(run.state.subscriptions, 1);
  assert.equal(run.state.published.length, 1);
  assert.equal(run.state.published[0].username, 'reader');
  // The days are the zone list's, not this device's.
  assert.deepEqual(run.state.published[0].payload, libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, FAR_ZONE, NOON));
  assert.notDeepEqual(run.state.published[0].payload.days, libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON).days);
  assert.equal(run.timer().ms, CONFIRM_TIMEOUT_MS, 'the write has its own deadline');

  // The listener echoes the write; nothing more is written.
  await run.acknowledge();
  assert.equal(run.timer().ms, SETTLE_MS);
  run.emit({ profile: profileOf(run.state.published[0].payload) });
  assert.equal(run.state.published.length, 1);

  // A second request during the pass starts nothing.
  run.publisher.request();
  assert.equal(run.state.watchers, 1);

  run.fire();
  assert.equal(run.state.watchers + run.state.profileWatchers, 0, 'the listeners are released');
  assert.equal(run.state.subscriptions, 1, 'the library was subscribed to once');
  assert.deepEqual(run.state.cleared, ['mark-1']);
  assert.equal(run.state.mark, null);
  assert.equal(run.state.timers.filter((timer) => timer.live).length, 0);
});

test('a library already in step is not written, and a reader with no profile publishes nothing', () => {
  const current = harness({ profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON)) });
  current.publisher.request();
  assert.deepEqual(current.state.published, []);
  current.fire();
  assert.equal(current.state.mark, null);

  // No profile: the library (thousands of documents) is never loaded.
  const none = harness({ profile: null });
  none.publisher.request();
  assert.deepEqual(none.state.published, []);
  assert.equal(none.state.subscriptions, 0);
  assert.equal(none.state.profileWatchers, 0);
  assert.equal(none.state.timers.filter((timer) => timer.live).length, 0);
  assert.equal(none.state.mark, null, 'nothing to publish: the mark goes');
  // "No profile" from the cache is not an answer.
  const cachedNone = harness({ profile: null, confirmed: false });
  cachedNone.publisher.request();
  assert.equal(cachedNone.state.mark, 'mark-1');
  assert.equal(cachedNone.state.profileWatchers, 1);
  // A profile deleted while its library is being watched is left alone.
  const deleted = harness({ profile: profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NO_ZONES, NOON)), confirmed: false });
  deleted.publisher.request();
  deleted.emit({ confirmed: true, profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON)) });
  deleted.emit({ profile: null, sessions: SESSIONS.slice(0, 1) });
  assert.deepEqual(deleted.state.published, []);
  deleted.fire();
  assert.equal(deleted.state.mark, null);

  // Still loading is neither: the pass waits.
  const loading = harness({ profile: undefined });
  loading.publisher.request();
  assert.equal(loading.timer().ms, CONFIRM_TIMEOUT_MS);
  loading.fire();
  assert.equal(loading.state.mark, 'mark-1');
});

test('a library the server never confirms keeps its mark for the next launch', () => {
  const offline = harness({ confirmed: false });
  offline.publisher.request();
  offline.fire();
  assert.equal(offline.state.watchers + offline.state.profileWatchers, 0);
  assert.deepEqual(offline.state.published, []);
  assert.deepEqual(offline.state.cleared, []);
  assert.equal(offline.state.mark, 'mark-1');
  // The next request starts over.
  offline.publisher.request();
  assert.equal(offline.state.profileWatchers, 1);
});

test('changes that arrive during a pass are published by it', async () => {
  const run = harness();
  run.publisher.request();
  assert.equal(run.state.published.length, 1);

  // A second change right after the first: the library moves while the
  // first write is still in flight.
  const fewer = SESSIONS.slice(0, 2);
  run.state.mark = 'mark-2';
  run.emit({ sessions: fewer });
  assert.equal(run.state.published.length, 1, 'one write at a time');
  await run.acknowledge();
  assert.equal(run.state.published.length, 2, 'the latest library is looked at when the write lands');
  assert.deepEqual(run.state.published[1].payload, libraryProfilePayload(BOOKS, fewer, AUTHORS, NO_ZONES, NOON));
  await run.acknowledge();

  // Each look restarts the settle window.
  const armed = run.timer();
  run.emit({ profile: profileOf(run.state.published[1].payload) });
  assert.notEqual(run.timer(), armed);

  run.fire();
  assert.deepEqual(run.state.cleared, ['mark-2'], 'the mark in place at the last look is the one covered');
  assert.equal(run.state.mark, null);
  assert.equal(run.state.watchers, 0);
});

test('a mark left after the last look starts another pass', () => {
  const run = harness({ profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NO_ZONES, NOON)) });
  run.publisher.request();
  // Marked, but its write has not reached the listeners yet.
  run.state.mark = 'mark-2';
  run.fire();
  assert.deepEqual(run.state.cleared, ['mark-1']);
  assert.equal(run.state.mark, 'mark-2');
  assert.equal(run.state.watchers, 1, 'a new pass is watching');
  assert.equal(run.state.subscriptions, 2);
});

test('a write the server does not take in time, or refuses, ends the pass and keeps the mark', async () => {
  const run = harness();
  run.publisher.request();
  const deadline = run.timer();
  assert.equal(deadline.ms, CONFIRM_TIMEOUT_MS);
  // Snapshots during the write do not push its deadline out.
  run.emit({ sessions: SESSIONS.slice(0, 2) });
  assert.equal(run.timer(), deadline);
  run.fire();
  assert.equal(run.state.watchers + run.state.profileWatchers, 0, 'the connection dropped under the write: no listener is left open');
  assert.deepEqual(run.state.cleared, [], 'nothing vouches for a write still in flight');
  assert.equal(run.state.mark, 'mark-1');
  // It lands after all, long after: the pass is over and stays over.
  await run.acknowledge();
  assert.equal(run.state.published.length, 1);
  assert.equal(run.state.watchers, 0);
  assert.equal(run.state.timers.filter((timer) => timer.live).length, 0);
  assert.deepEqual(run.state.cleared, []);

  const failing = harness();
  failing.publisher.request();
  failing.state.settle[0].reject(new Error('permission-denied'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failing.state.published.length, 1, 'not retried: a refused write would be refused again');
  assert.equal(failing.state.watchers, 0, 'the pass is over');
  assert.equal(failing.state.timers.filter((timer) => timer.live).length, 0);
  assert.deepEqual(failing.state.cleared, [], 'a pass with a failed write vouches for nothing');
  assert.equal(failing.state.mark, 'mark-1');
});

test('/me opening mid-pass takes over, and stop ends a pass without touching the mark', async () => {
  const run = harness({ confirmed: false });
  run.publisher.request();
  run.state.held = true;
  run.emit({ confirmed: true });
  assert.deepEqual(run.state.published, [], '/me writes it, not the publisher too');
  assert.equal(run.state.watchers + run.state.profileWatchers, 0);
  assert.equal(run.state.subscriptions, 0);
  assert.equal(run.state.mark, 'mark-1');
  assert.equal(run.state.timers.filter((timer) => timer.live).length, 0);
  // /me closes: the pass that follows finds the profile in step.
  run.state.held = false;
  run.publisher.request();
  assert.equal(run.state.watchers, 1);

  // The same once the library is being watched.
  const late = harness();
  late.publisher.request();
  await late.acknowledge();
  late.state.held = true;
  late.emit({ sessions: SESSIONS.slice(0, 1) });
  assert.equal(late.state.published.length, 1);
  assert.equal(late.state.watchers + late.state.profileWatchers, 0);
  assert.equal(late.state.mark, 'mark-1');

  const stopped = harness({ confirmed: false });
  stopped.publisher.request();
  stopped.publisher.stop();
  assert.equal(stopped.state.watchers + stopped.state.profileWatchers, 0);
  assert.equal(stopped.state.timers.filter((timer) => timer.live).length, 0);
  assert.equal(stopped.state.mark, 'mark-1');
  stopped.publisher.stop();
});

test('every write that changes the statistics marks the profile, and the app publishes from every page', () => {
  const db = source('src/lib/firebase/db.ts');
  const wrapped = [...db.matchAll(/^Database\.(\w+) = refreshesProfile\(/gm)].map((match) => match[1]).sort();
  assert.deepEqual(wrapped, [
    'addBook',
    'addPageUpdate',
    'addReading',
    'deleteBook',
    'deleteReadingSession',
    'startPlannedEntry',
    'updateBook',
    'updateReadingSession',
  ]);
  // Every reported writer is on one list or the other, so a new one has to
  // be placed: these change no published statistic (the profile's own
  // writes, the reading plan, and the zone entry the others leave).
  const writers = [...db.matchAll(/^Database\.(\w+) = reportWriteFailures\(/gm)].map((match) => match[1]);
  assert.deepEqual(writers.filter((name) => !wrapped.includes(name)).sort(), [
    'addPlannedEntry',
    'addProfileLink',
    'deleteProfile',
    'disableProfileDiscovery',
    'enableProfileDiscovery',
    'recordReadingZone',
    'removePlannedEntry',
    'setReadingPlanScenario',
    'updatePlannedEntry',
    'updateProfile',
    'writePlanEntries',
  ]);
  assert.deepEqual(wrapped.filter((name) => !writers.includes(name)), []);
  // Marked before the write is queued, announced once it is acknowledged,
  // and a write that throws before it is queued still throws synchronously.
  const wrapper = db.slice(db.indexOf('function refreshesProfile'), db.indexOf('Database.addPageUpdate = refreshesProfile'));
  // The zone is noted as of before the write stamps its own time, so the
  // entry is in effect for the session it accompanies; the session's own
  // write is queued first, so nothing about the zone can prevent it.
  assert.match(wrapper, /const at = Date\.now\(\);\s*markProfileStale\(uid\);\s*const completion = method\(\.\.\.args\);\s*zoneLedger\.note\(uid, at, deviceTimeZone\(\)\);\s*void completion\.then\(\(\) => profileChangeLanded\(uid\), \(\) => \{\}\);\s*return completion;/);
  // What the ledger decides to record is its own write: a refused entry
  // leaves the session's write alone (tests/reading-zones.test.ts covers
  // the deciding).
  assert.match(db, /const zoneLedger = readingZoneLedger\(\(uid, \{ since, timeZone \}\) => \{[\s\S]*?void Database\.recordReadingZone\(\{ userId: uid, since, timeZone \}\)\.then\(undefined, \(\) => \{\}\);\s*\}\);/);
  // An append, which also creates the document; the list the write path
  // compares with is the listener's latest, and goes when it stops.
  assert.match(db, /static recordReadingZone\(\{ userId, since, timeZone \}: RecordReadingZoneInput\): Promise<void> \{\s*return setDoc\(\s*doc\(db, 'users', userId, 'settings', 'readingZones'\),\s*\{ zones: arrayUnion\(\{ since: Timestamp\.fromMillis\(since\), timeZone \}\) \},\s*\{ merge: true \},\s*\);/);
  const zonesStore = db.slice(db.indexOf('static getReadingZones('), db.indexOf('static getReadingZonesState('));
  assert.match(zonesStore, /diagnosticSnapshot\('reading-zones', doc\(db, 'users', userId, 'settings', 'readingZones'\)/);
  assert.match(zonesStore, /readingZonesStates\.recordDecode\(userId, snapshot\.metadata, \(\) => \(snapshot\.exists\(\)\s*\? decodeStored\(\(\) => decodeReadingZones\(snapshot\.data\(\), snapshot\.ref\.path\)\)\s*: \[\]\)\);\s*zoneLedger\.loaded\(userId, zones\);/);
  assert.match(zonesStore, /if \(key === delivered\) return;\s*delivered = key;\s*set\(zones\);/);
  assert.match(zonesStore, /listenErrorWithState\('load your reading time zones', readingZonesStates, userId\), \{ includeMetadataChanges: true \}\);/);
  assert.match(zonesStore, /stop\(\);\s*zoneLedger\.stopped\(userId\);\s*readingZonesStates\.stop\(userId\);/);
  assert.doesNotMatch(wrapper, /async/);
  // The wrappers go on after the failure reporting, so they see its result.
  assert.ok(db.lastIndexOf('= reportWriteFailures(') < db.indexOf('= refreshesProfile('));

  const shell = source('src/lib/components/AppShell.svelte');
  assert.match(shell, /import\('\$lib\/profile-publish\.ts'\)\.then\(\(\{ startProfilePublishing \}\) => \{\s*if \(!cancelled\) stopPublishing = startProfilePublishing\(userId\);/);
  assert.match(shell, /cancelled = true;\s*stopPublishing\?\.\(\);/);

  const wiring = source('src/lib/profile-publish.ts');
  for (const input of [
    'Database.getAllBooks(uid)',
    'Database.getAllReadingSessions(uid)',
    'Database.getAuthors()',
    'Database.getReadingZones(uid)',
    'Database.getMyProfile(uid)',
    'Database.getAllBooksState(uid)',
    'Database.getReadingHistoryState(uid)',
    'Database.getAuthorsState()',
    'Database.getReadingZonesState(uid)',
    'Database.getMyProfileState(uid)',
  ]) {
    assert.ok(wiring.includes(input), input);
  }
  assert.match(wiring, /\[Database\.getMyProfile\(uid\), Database\.getMyProfileState\(uid\)\],\s*\(\[value, state\]\) => \(\{ value, confirmed: profileInputsConfirmed\(\[state\]\) \}\)/);
  assert.match(wiring, /watchProfile: \(listener\) => wholeSnapshots\(profile\.subscribe, \(\{ value, confirmed \}\) => listener\(value, confirmed\)\),/);
  assert.match(wiring, /confirmed: profileInputsConfirmed\(states\)/);
  // Stats only: no names, links or visibility ride along.
  assert.match(wiring, /Database\.updateProfile\(\{ userId: uid, username, edits: \{\}, payload \}\)/);
  // Own account, online; the day's first use is a mark of its own.
  assert.match(wiring, /const request = \(\) => \{\s*if \(!navigator\.onLine \|\| auth\.currentUser\?\.uid !== uid\) return;[\s\S]*?if \(zones !== undefined\) markProfileStaleDaily\(uid, readingDayEndIn\(new Date\(\), zones\)\.toISOString\(\)\);\s*publisher\.request\(\);\s*\};/);
  assert.match(wiring, /window\.addEventListener\('online', request\);/);
  // A phone resumes the app far more often than it launches it.
  assert.match(wiring, /const resumed = \(\) => \{\s*if \(document\.visibilityState === 'visible'\) request\(\);\s*\};/);
  assert.match(wiring, /document\.addEventListener\('visibilitychange', resumed\);/);
  assert.match(wiring, /document\.removeEventListener\('visibilitychange', resumed\);/);
  assert.match(wiring, /const launch = setTimeout\(\(\) => \{\s*launched = true;\s*request\(\);\s*\}, LAUNCH_DELAY_MS\);/);
  assert.match(wiring, /onProfilePublishingReleased\(request\)/);
  // The zone list is watched on every page, for the write path.
  // A list this device has not published with is a mark, served at once;
  // one that arrives or changes after the launch re-dates the day's mark.
  assert.match(wiring, /const stopZones = Database\.getReadingZones\(uid\)\.subscribe\(\(list\) => \{\s*zones = list;\s*if \(list === undefined\) return;\s*if \(markProfileStaleForZones\(uid, JSON\.stringify\(list\)\) \|\| launched\) request\(\);\s*\}\);/);
  assert.match(wiring, /window\.removeEventListener\('online', request\);\s*stopZones\(\);/);
  assert.match(wiring, /if \(changed === uid\) request\(\);/);

  // /me stands the publisher down for as long as it is mounted.
  assert.match(source('src/routes/me/+page.svelte'), /\$effect\(\(\) => holdProfilePublishing\(\)\);/);
});
