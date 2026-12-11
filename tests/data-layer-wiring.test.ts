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
