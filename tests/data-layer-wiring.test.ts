// Page wiring the pure helpers cannot see: which listeners a page keys on,
// and which gate the /me profile sync goes through. Source-level, like
// first-book.test.ts, because nothing here can mount a Svelte page against
// Firestore.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('/me publishes its profile only from server-confirmed books, sessions, authors, zones and profile', () => {
  const me = source('src/routes/me/+page.svelte');
  assert.match(
    me,
    /profileInputsConfirmed\(\[booksState, sessionsState, authorsState, zonesState, profileState\]\)/,
  );
  for (const [state, getter] of [
    ['booksState', /Database\.getAllBooksState\(userId\)/],
    ['sessionsState', /Database\.getReadingHistoryState\(userId\)/],
    ['authorsState', /Database\.getAuthorsState\(\)/],
    ['zonesState', /Database\.getReadingZonesState\(userId\)/],
    ['profileState', /Database\.getMyProfileState\(userId\)/],
  ] as const) {
    assert.match(me, new RegExp(`${getter.source}\\.subscribe\\(\\(state\\) => \\(${state} = state\\)\\)`));
  }
  // The auto-sync effect returns before persisting unless confirmed.
  const effect = me.slice(me.indexOf('Keep the published doc in step'));
  const gate = effect.indexOf('if (!userId || !syncInputsConfirmed) return;');
  assert.ok(gate > 0, 'the sync effect checks the gate');
  const persist = effect.indexOf('void persistProfileWithFeedback()');
  assert.ok(persist > 0, 'the sync effect persists');
  assert.ok(gate < persist, 'only after the gate');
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
// confirmed"), record the state only through recordDecode (after its
// snapshot decodes; 'failed' when it throws, listener-state.test.ts), mark
// it failed when the listener dies, and reset it when the listener stops:
// a stopped or failed listener leaves retained data that nothing confirms
// any more.
test('db.ts state listeners deliver metadata changes, fail on error and reset on stop', () => {
  const db = source('src/lib/firebase/db.ts');
  const listeners = [
    { name: 'authors', states: 'catalogAuthorsStates', key: 'CATALOG_AUTHORS_KEY', label: 'load the author catalog' },
    { name: 'books', states: 'allBooksStates', key: 'userId', label: 'load your books' },
    { name: 'profile', states: 'profileStates', key: 'userId', label: 'load your public profile' },
    { name: 'history', states: 'historyStates', key: 'userId', label: 'load reading sessions' },
    { name: 'recent-history', states: 'recentReadingStates', key: 'key', label: 'load recent reading sessions' },
  ];
  for (const { name, states, key, label } of listeners) {
    const start = db.indexOf(`diagnosticSnapshot('${name}',`);
    assert.ok(start > 0, name);
    const teardownStart = db.indexOf('return () => {', start);
    const callback = db.slice(start, teardownStart);
    const teardown = db.slice(teardownStart, db.indexOf('};', teardownStart));
    assert.ok(callback.includes(`${states}.recordDecode(${key}, snapshot.metadata, () => decode(snapshot))`), `${name} records its state after decoding`);
    assert.doesNotMatch(callback, new RegExp(`${states}\\.(?:fail|stop)\\(`), `${name} records no state outside recordDecode`);
    assert.ok(
      callback.includes(`}, listenErrorWithState('${label}', ${states}, ${key}), { includeMetadataChanges: true });`),
      `${name} delivers metadata changes and fails its state on error`,
    );
    assert.match(teardown, /stop\(\);/, name);
    assert.ok(teardown.includes(`${states}.stop(${key});`), `${name} resets its state on stop`);
  }
  // The profile listener's unchanged-snapshot shortcut lives in
  // wholeSnapshotDecoder (snapshot-decode.test.ts).
  const profile = db.slice(db.indexOf('static getMyProfile('));
  assert.match(profile.slice(0, profile.indexOf('\n  }\n')), /const decode = wholeSnapshotDecoder\(/);
  const onError = db.slice(db.indexOf('function listenErrorWithState('));
  const body = onError.slice(0, onError.indexOf('\n}\n'));
  assert.match(body, /return \(error: FirestoreError\) => \{\s*states\.fail\(key\);\s*report\(error\);/);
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

test('/me edits an existing profile with fresh stats or none, and creates only from a confirmed "no profile"', () => {
  const me = source('src/routes/me/+page.svelte');
  assert.match(me, /return profileEditPayload\(syncInputsConfirmed, \(\) => statisticsOf\(books\)\);/);
  // Only creating a profile (born private) builds stats directly; every
  // write to an existing one goes through editPayload.
  assert.equal(me.match(/\.\.\.statisticsOf\(/g)?.length, 1);
  assert.match(me, /await Database\.createProfile\(\{[^}]*\.\.\.statisticsOf\(books\),\s*\}\);/);
  assert.equal(me.match(/payload: editPayload\(books\),/g)?.length, 3);
  assert.doesNotMatch(me, /\.\.\.editPayload\(/);
  // A "no profile" from the cache is no proof: the create waits for the
  // profile listener's server confirmation.
  const save = me.slice(me.indexOf('async function saveProfile()'));
  const gate = save.indexOf('if (!myProfile && !profileInputsConfirmed([profileState])) {');
  assert.ok(gate > 0, 'saveProfile gates creation');
  assert.ok(gate < save.indexOf('await Database.createProfile('), 'before it creates');
  assert.match(save.slice(gate, save.indexOf('}', gate)), /return;/);
});

test('/to-read keeps the loaded sessions while a re-anchored window loads', () => {
  const page = source('src/routes/to-read/+page.svelte');
  assert.match(page, /if \(sessions !== undefined\) heldSessions = \{ userId: owner, sessions \};/);
  assert.match(
    page,
    /const recentSessions = \$derived\(\s*heldSessions !== undefined && heldSessions\.userId === userId \? heldSessions\.sessions : undefined,\s*\);/,
  );
  assert.match(page, /const loading = \$derived\(planPageLoading\(\{\s*booksLoaded: allBooks !== undefined,\s*planLoaded: plan !== undefined,\s*sessionsLoaded: recentSessions !== undefined,\s*historyState,\s*\}\)\);/);
});

// The rules suite runs profileWrites.ts against the emulator; db.ts must
// hand it the app's instance and the decoder that surfaces bad data, and
// /me must hand it only what the user changed: never a field from its
// cached copy of the profile, which may be behind another device's edit.
test('/me edits the profile through profileWrites.ts with only the changed fields', () => {
  const db = source('src/lib/firebase/db.ts');
  assert.match(db, /const profileWriteStore = createProfileWriteStore\(db\);/);
  assert.match(db, /static updateProfile\(input: ProfileUpdate\): Promise<void> \{\s*return updateProfileWrite\(profileWriteStore, input\);\s*\}/);
  assert.match(db, /static renameProfile\(input: ProfileRename\): Promise<void> \{\s*return renameProfileWrite\(\s*profileWriteStore,\s*\(username, data, path\) => decodeStored\(\(\) => decodeProfile\(username, data, path\)\),\s*input,\s*\);\s*\}/);

  const me = source('src/routes/me/+page.svelte');
  const calls = [...me.matchAll(/Database\.(?:updateProfile|renameProfile)\(\{([^}]*)\}\)/g)].map((match) => match[1]);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.doesNotMatch(call, /myProfile\.(?:public|links|givenName|familyName)|isDiscoverable|\.\.\.names/, call);
  }
  // A save diffs the names against the latest profile snapshot, never the
  // seed, and renames only when the slug differs from that snapshot's.
  assert.match(me, /const editedNames = myProfile\s*\?\s*changedNames\(\{ givenName: myProfile\.givenName, familyName: myProfile\.familyName \}, names\)/);
  assert.equal(me.match(/edits: editedNames,/g)?.length, 2);
  assert.match(me, /\} else if \(chosenSlug === myProfile\.username\) \{\s*await Database\.updateProfile\(/);
  // The form is seeded from the first snapshot (or the default slug), and
  // a later snapshot moves every field the user has not edited, the slug
  // included.
  assert.match(me, /if \(!profileFormSeeded\) \{\s*const seeded = profileFormOf\(profile, defaultProfileSlug\(username\)\);\s*profileGivenName = seeded\.givenName;\s*profileFamilyName = seeded\.familyName;\s*profileSlug = seeded\.slug;\s*profileServerForm = seeded;\s*profileFormSeeded = true;\s*return;\s*\}\s*const next = followServerProfile\(\s*\{ givenName: profileGivenName, familyName: profileFamilyName, slug: profileSlug \},\s*profileServerForm,\s*profile,\s*defaultProfileSlug\(username\),\s*\);\s*profileGivenName = next\.form\.givenName;\s*profileFamilyName = next\.form\.familyName;\s*profileSlug = next\.form\.slug;\s*profileServerForm = next\.previous;/);
  // A save writes what these make of the fields, which the follow compares by.
  assert.match(me, /const typedSlug = profileSlug, typedGiven = profileGivenName, typedFamily = profileFamilyName;\s*const chosenSlug = profileSlugInput\(typedSlug\);\s*const chosenGiven = profileNameInput\(typedGiven\);\s*const chosenFamily = profileNameInput\(typedFamily\);/);
  // Once the save resolves, a field another snapshot moved or the user
  // typed on during it keeps that text (settleSavedField).
  assert.match(me, /profileGivenName = settleSavedField\(profileGivenName, typedGiven, chosenGiven\);\s*profileFamilyName = settleSavedField\(profileFamilyName, typedFamily, chosenFamily\);\s*profileSlug = settleSavedField\(profileSlug, typedSlug, chosenSlug\);/);
  assert.doesNotMatch(me, /profileGivenName = chosenGiven;|profileFamilyName = chosenFamily;|profileSlug = chosenSlug;/);
  assert.match(me, /persistProfileWithFeedback\(\{ isPublic: input\.checked \}, !input\.checked\)/);
  assert.match(me, /persistProfileWithFeedback\(\{ removeLink: myProfile\.links\[index\] \}\)/);
});
