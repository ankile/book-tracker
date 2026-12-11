// Page wiring the pure helpers cannot see: which listeners a page keys on,
// and which gate the /me profile sync goes through. Source-level, like
// first-book.test.ts, because nothing here can mount a Svelte page against
// Firestore.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('/me publishes its profile only from server-confirmed books, sessions, authors and profile', () => {
  const me = source('src/routes/me/+page.svelte');
  assert.match(
    me,
    /profileInputsConfirmed\(\[booksState, sessionsState, authorsState, profileState\]\)/,
  );
  for (const [state, getter] of [
    ['booksState', /Database\.getAllBooksState\(userId\)/],
    ['sessionsState', /Database\.getReadingHistoryState\(userId\)/],
    ['authorsState', /Database\.getAuthorsState\(\)/],
    ['profileState', /Database\.getMyProfileState\(userId\)/],
  ] as const) {
    assert.match(me, new RegExp(`${getter.source}\\.subscribe\\(\\(state\\) => \\(${state} = state\\)\\)`));
  }
  // The auto-sync effect returns before persisting unless confirmed.
  const effect = me.slice(me.indexOf('Keep the published doc in step'));
  const gate = effect.indexOf('if (!userId || !syncInputsConfirmed) return;');
  assert.ok(gate > 0, 'the sync effect checks the gate');
  assert.ok(gate < effect.indexOf('void persistProfileWithFeedback();'), 'before it persists');
});

test('/to-read reads only the sessions its budget window can count', () => {
  const page = source('src/routes/to-read/+page.svelte');
  assert.doesNotMatch(page, /getAllReadingSessions|getReadingHistoryState/);
  // The cutoff is budgetQueryStart's, applied once: db.ts queries from the
  // date it is given.
  assert.match(page, /const windowStart = \$derived\(budgetQueryStart\(now\)\.getTime\(\)\);/);
  assert.match(page, /const since = new Date\(windowStart\);\s*return Database\.getRecentReadingSessions\(userId, since\)/);
  assert.match(page, /Database\.getRecentReadingState\(userId, since\)/);
});

test('page listeners key on the uid, not on the re-emitted user object', () => {
  for (const path of [
    'src/routes/+page.svelte',
    'src/routes/finished/+page.svelte',
    'src/routes/isbns/+page.svelte',
    'src/routes/authors/+page.svelte',
    'src/routes/me/+page.svelte',
    'src/routes/to-read/+page.svelte',
  ]) {
    const page = source(path);
    assert.match(page, /const userId = \$derived\(\$user\?\.uid\);/, path);
    // No effect reads $user to start a listener.
    assert.doesNotMatch(page, /\$effect\(\(\) => \{\s*(?:const \w+ = \$user|if \(\$user\))/, path);
    assert.doesNotMatch(page, /Database\.get\w+\(\$user/, path);
  }
});

test('PlanQueue stops its drag frame loop and key listener on unmount', () => {
  const queue = source('src/lib/components/plan/PlanQueue.svelte');
  const teardown = queue.slice(queue.indexOf('$effect(() => () => {'));
  assert.ok(teardown.length < queue.length, 'an unmount teardown exists');
  const body = teardown.slice(0, teardown.indexOf('});'));
  assert.match(body, /cancelAnimationFrame\(frame\)/);
  assert.match(body, /window\.removeEventListener\('keydown', dragKey\)/);
});

// The listeners behind /me's publish gate and /to-read's budget state. Each
// must deliver metadata-only snapshots (or the state never reaches "server
// confirmed"), record the state only once its snapshot decodes, and
// withdraw it when the listener stops or dies: a stopped or failed listener
// leaves retained data that nothing confirms any more.
test('db.ts state listeners deliver metadata changes and withdraw their state on stop and on error', () => {
  const db = source('src/lib/firebase/db.ts');
  const listeners = [
    { name: 'authors', stores: 'catalogAuthorsStateStores', key: 'CATALOG_AUTHORS_KEY', label: 'load the author catalog' },
    { name: 'books', stores: 'allBooksStateStores', key: 'userId', label: 'load your books' },
    { name: 'profile', stores: 'profileStateStores', key: 'userId', label: 'load your public profile' },
    { name: 'history', stores: 'historyStateStores', key: 'userId', label: 'load reading sessions' },
    { name: 'recent-history', stores: 'recentReadingStateStores', key: 'key', label: 'load recent reading sessions' },
  ];
  for (const { name, stores, key, label } of listeners) {
    const start = db.indexOf(`diagnosticSnapshot('${name}',`);
    assert.ok(start > 0, name);
    const teardownStart = db.indexOf('return () => {', start);
    const callback = db.slice(start, teardownStart);
    const teardown = db.slice(teardownStart, db.indexOf('};', teardownStart));
    // The state is recorded through recordedDecode, after the decode; the
    // only direct record is the profile's unchanged-snapshot shortcut.
    assert.ok(callback.includes(`recordedDecode(${stores}, ${key}, snapshot.metadata, () =>`), `${name} records its state after decoding`);
    const direct = callback.split(`setSnapshotState(${stores}, ${key}, snapshot.metadata);`).length - 1;
    assert.equal(direct, name === 'profile' ? 1 : 0, `${name} records no state ahead of its decode`);
    assert.ok(
      callback.includes(`}, listenErrorWithState('${label}', ${stores}, ${key}), { includeMetadataChanges: true });`),
      `${name} delivers metadata changes and withdraws its state on error`,
    );
    assert.match(teardown, /stop\(\);/, name);
    assert.ok(teardown.includes(`setSnapshotState(${stores}, ${key}, undefined);`), `${name} withdraws its state on stop`);
  }
  const recorded = db.slice(db.indexOf('function recordedDecode<T>('));
  assert.match(recorded.slice(0, recorded.indexOf('\n}\n')), /decodeThenRecord\(decode, \(succeeded\) => setSnapshotState\(stores, key, succeeded \? metadata : undefined\)\)/);
  const profile = db.slice(db.indexOf("diagnosticSnapshot('profile',"));
  assert.match(profile, /return;\n {8}\}\n(?: {8}\/\/.*\n)* {8}delivered = false;/, 'a profile snapshot that fails to decode leaves the next one to decode again');
  const onError = db.slice(db.indexOf('function listenErrorWithState('));
  const body = onError.slice(0, onError.indexOf('\n}\n'));
  assert.match(body, /return \(error: FirestoreError\) => \{\s*setSnapshotState\(stores, key, undefined\);\s*report\(error\);/);
});

test('db.ts reads word estimates under the per-edition refresh and stores its stamps', () => {
  const db = source('src/lib/firebase/db.ts');
  const method = db.slice(db.indexOf('static async getWordEstimates('));
  const body = method.slice(0, method.indexOf('\n  }\n'));
  assert.match(body, /wordEstimateServerReads = new EditionServerReads\(localStorage\.getItem\(WORD_ESTIMATE_SERVER_READS_KEY\)\);/);
  assert.match(body, /readTrackedEdition\(serverReads, editionId, now, \{/);
  // A refusal must be classed as one, never as an unreachable server (which
  // would forget the read) or an error.
  assert.match(body, /denied: \(error\) => error instanceof FirebaseError && error\.code === 'permission-denied',/);
  assert.match(body, /unreachable: \(error\) => error instanceof FirebaseError && error\.code === 'unavailable',/);
  assert.match(body, /if \(outcome\.kind === 'unreachable'\) wordEstimateReads\.delete\(editionId\);/);
  assert.match(body, /if \(outcome\.kind !== 'read' \|\| !outcome\.snapshot\.exists\(\)\) return null;/);
  assert.match(body, /const stamps = serverReads\.takeChanges\(Date\.now\(\)\);\s*if \(stamps !== null\) localStorage\.setItem\(WORD_ESTIMATE_SERVER_READS_KEY, stamps\);/);
});

test('db.ts listens to the windowed sessions through the query the rules test runs', () => {
  const db = source('src/lib/firebase/db.ts');
  const method = db.slice(db.indexOf('static getRecentReadingSessions('));
  assert.match(
    method.slice(0, method.indexOf('\n  }\n')),
    /const q = recentReadingQuery\(collectionGroup\(db, 'updates'\), doc\(db, 'users', userId\), since\);/,
  );
  assert.match(
    source('tests/reading-plan-rules.test.ts'),
    /recentReadingQuery\(collectionGroup\(db, 'updates'\), doc\(db, 'users', uid\), cutoff\.toDate\(\)\)/,
  );
});

test('/me edits an existing profile with the published stats unless its inputs are confirmed', () => {
  const me = source('src/routes/me/+page.svelte');
  assert.match(me, /return profileEditPayload\(syncInputsConfirmed, profile, \(\) => buildProfilePayload\(books, sessionDays, profileRecords\)\);/);
  // Only creating a profile (born private) builds stats directly; every
  // write to an existing one goes through editPayload.
  assert.equal(me.match(/\.\.\.buildProfilePayload\(/g)?.length, 1);
  assert.match(me, /await Database\.createProfile\(\{[^}]*\.\.\.buildProfilePayload\(books, sessionDays, profileRecords\),\s*\}\);/);
  assert.equal(me.match(/\.\.\.editPayload\(myProfile, books\),/g)?.length, 3);
});

test('/to-read keeps the loaded sessions while a re-anchored window loads', () => {
  const page = source('src/routes/to-read/+page.svelte');
  assert.match(page, /if \(sessions !== undefined\) heldSessions = \{ userId: owner, sessions \};/);
  assert.match(
    page,
    /const recentSessions = \$derived\(\s*heldSessions !== undefined && heldSessions\.userId === userId \? heldSessions\.sessions : undefined,\s*\);/,
  );
  assert.match(page, /const loading = \$derived\(allBooks === undefined \|\| plan === undefined \|\| recentSessions === undefined\);/);
});
