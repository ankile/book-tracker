import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Author } from '../src/lib/interfaces/author.ts';
import type { TimestampLike } from '../src/lib/interfaces/common.ts';
import type { ProfilePayload } from '../src/lib/interfaces/profile.ts';
import type { ReadingUpdateView } from '../src/lib/interfaces/reading.ts';
import { libraryProfilePayload, momentumOn, type ProfileBookView } from '../src/lib/utils/profilePayload.ts';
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
const NOON = new Date('2026-03-12T12:00:00');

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
  const morning = momentumOn(SESSIONS, new Date('2026-03-12T08:00:00.123'));
  const night = momentumOn(SESSIONS, new Date('2026-03-13T01:30:00.456'));
  assert.deepEqual(morning, night);
  assert.notDeepEqual(momentumOn(SESSIONS, new Date('2026-03-13T08:00:00')), morning, 'the next day moves it');

  // A session logged an hour ago is inside the window.
  const today = [...SESSIONS, reading('b', '2026-03-12T11:00:00', 300, 60)];
  const before = momentumOn(SESSIONS, NOON);
  const after = momentumOn(today, NOON);
  assert.ok(before !== null && after !== null);
  assert.equal(after.recentPagesPerDay - before.recentPagesPerDay, 300 / 30);
});

test('the publisher and /me build the published statistics from the same pieces', () => {
  const payload = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON);
  assert.deepEqual(payload.days.map((day) => [day.day, day.pagesRead, day.timeRead, day.sessions]), [
    ['2026-01-05', 30, 60, 1],
    ['2026-01-06', 40, 45, 1],
    ['2026-03-10', 25, 30, 1],
  ]);
  assert.equal(payload.stats.totalBooks, 2);
  assert.equal(payload.stats.finishedBooks, 1);
  assert.equal(payload.stats.authors, 1);
  assert.deepEqual(payload.years.map((year) => [year.year, year.count]), [[2026, 1]]);
  assert.deepEqual(payload.records?.momentum, momentumOn(SESSIONS, NOON));
  assert.deepEqual(payload.records?.superlatives.biggestDay, { day: '2026-01-06', pages: 40 });
  assert.deepEqual(payload.records?.superlatives.longestSession, { minutes: 60 }, 'no title, no date');
  assert.equal(libraryProfilePayload(BOOKS, [], AUTHORS, NOON).records, null);

  // The same at any hour of the day, so a second look writes nothing.
  assert.ok(profilePayloadEqual(profileOf(payload), libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, new Date('2026-03-12T23:00:00'))));

  const me = source('src/routes/me/+page.svelte');
  assert.match(me, /const analyticsBooks = \$derived\(analyticsBooksOf\(allBooks \?\? \[\], authorList\)\);/);
  assert.match(me, /const momentum = \$derived\(momentumOn\(allSessions \?\? \[\], new Date\(\)\)\);/);
  assert.match(me, /const profileRecords = \$derived\(publishedRecords\(momentum, superlatives\)\);/);
  assert.match(me, /buildProfilePayload\(analyticsBooks, sessionDays, profileRecords\)/);
});

test('a device writes only statistics that changed since it last saw them published', () => {
  const mine = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON);
  // Another device's view of the same library: a day later, say, or in
  // another time zone.
  const theirs = libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, new Date('2026-03-14T12:00:00'));
  assert.notEqual(profilePayloadKey(mine), profilePayloadKey(theirs));

  // Nothing known yet and the copy differs: write.
  assert.deepEqual(profileSyncStep(profileOf(theirs), mine, null), { write: true, settled: null });
  // In step: nothing to write, and these statistics are remembered.
  const inStep = profileSyncStep(profileOf(mine), mine, null);
  assert.deepEqual(inStep, { write: false, settled: profilePayloadKey(mine) });
  // The other device then writes its view. Mine has not changed: leave it.
  assert.deepEqual(profileSyncStep(profileOf(theirs), mine, inStep.settled), { write: false, settled: inStep.settled });
  // A session I log changes mine: write.
  const more = libraryProfilePayload(BOOKS, [...SESSIONS, reading('b', '2026-03-12T09:00:00', 10, 10)], AUTHORS, NOON);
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
  assert.match(effect, /persistProfileWithFeedback\(\)\.then\(\(saved\) => \{\s*if \(saved\) settledPayload = key;/);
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

  // Sign-out forgets every account's mark and nothing else.
  markProfileStale('owner', store);
  markProfileStale('someone-else', store);
  store.setItem('togglStuckReported:owner', '1');
  forgetProfileStaleMarks(store);
  assert.deepEqual([...store.values.keys()], ['togglStuckReported:owner']);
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
  assert.match(source('src/lib/profile-publish.ts'), /watch: \(listener\) => wholeSnapshots\(inputs\.subscribe, listener\),/);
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
    profile: profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NOON)),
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
  const profile = profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NOON));
  run.emit({ confirmed: true, profile: undefined });
  assert.equal(run.state.published.length, 0);

  run.emit({ profile });
  assert.equal(run.state.subscriptions, 1);
  assert.equal(run.state.published.length, 1);
  assert.equal(run.state.published[0].username, 'reader');
  assert.deepEqual(run.state.published[0].payload, libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON));
  assert.equal(run.timer().ms, SETTLE_MS);

  // The listener echoes the write; nothing more is written.
  await run.acknowledge();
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
  const current = harness({ profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON)) });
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
  const deleted = harness({ profile: profileOf(libraryProfilePayload(BOOKS, [], AUTHORS, NOON)), confirmed: false });
  deleted.publisher.request();
  deleted.emit({ confirmed: true, profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON)) });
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

  // A book's sessions go a moment after the book: the library moves while
  // the first write is still in flight, then again after it.
  const fewer = SESSIONS.slice(0, 2);
  run.state.mark = 'mark-2';
  run.emit({ sessions: fewer });
  assert.equal(run.state.published.length, 1, 'one write at a time');
  await run.acknowledge();
  assert.equal(run.state.published.length, 2, 'the latest library is looked at when the write lands');
  assert.deepEqual(run.state.published[1].payload, libraryProfilePayload(BOOKS, fewer, AUTHORS, NOON));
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
  const run = harness({ profile: profileOf(libraryProfilePayload(BOOKS, SESSIONS, AUTHORS, NOON)) });
  run.publisher.request();
  // Marked, but its write has not reached the listeners yet.
  run.state.mark = 'mark-2';
  run.fire();
  assert.deepEqual(run.state.cleared, ['mark-1']);
  assert.equal(run.state.mark, 'mark-2');
  assert.equal(run.state.watchers, 1, 'a new pass is watching');
  assert.equal(run.state.subscriptions, 2);
});

test('the settle window does not close on a write in flight, and a failed write keeps the mark', async () => {
  const run = harness();
  run.publisher.request();
  run.fire();
  assert.equal(run.state.watchers, 1, 'still watching: the write has not landed');
  assert.deepEqual(run.state.cleared, []);
  await run.acknowledge();
  run.fire();
  assert.deepEqual(run.state.cleared, ['mark-1']);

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
  // Marked before the write is queued, announced once it is acknowledged,
  // and a write that throws before it is queued still throws synchronously.
  const wrapper = db.slice(db.indexOf('function refreshesProfile'), db.indexOf('Database.addPageUpdate = refreshesProfile'));
  assert.match(wrapper, /markProfileStale\(uid\);\s*const completion = method\(\.\.\.args\);\s*void completion\.then\(\(\) => profileChangeLanded\(uid\), \(\) => \{\}\);\s*return completion;/);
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
    'Database.getMyProfile(uid)',
    'Database.getAllBooksState(uid)',
    'Database.getReadingHistoryState(uid)',
    'Database.getAuthorsState()',
    'Database.getMyProfileState(uid)',
  ]) {
    assert.ok(wiring.includes(input), input);
  }
  assert.match(wiring, /\[Database\.getMyProfile\(uid\), Database\.getMyProfileState\(uid\)\],\s*\(\[value, state\]\) => \(\{ value, confirmed: profileInputsConfirmed\(\[state\]\) \}\)/);
  assert.match(wiring, /watchProfile: \(listener\) => wholeSnapshots\(profile\.subscribe, \(\{ value, confirmed \}\) => listener\(value, confirmed\)\),/);
  assert.match(wiring, /confirmed: profileInputsConfirmed\(states\)/);
  // Stats only: no names, links or visibility ride along.
  assert.match(wiring, /Database\.updateProfile\(\{ userId: uid, username, edits: \{\}, payload \}\)/);
  assert.match(wiring, /if \(navigator\.onLine && auth\.currentUser\?\.uid === uid\) publisher\.request\(\);/);
  assert.match(wiring, /window\.addEventListener\('online', request\);/);
  assert.match(wiring, /onProfilePublishingReleased\(request\)/);
  assert.match(wiring, /if \(changed === uid\) request\(\);/);

  // /me stands the publisher down for as long as it is mounted.
  assert.match(source('src/routes/me/+page.svelte'), /\$effect\(\(\) => holdProfilePublishing\(\)\);/);
});
