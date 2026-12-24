import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The Svelte side cannot run under node:test; pin the wiring of the
// empty-library call to action on the main page.
const routeSource = readFileSync('src/routes/+page.svelte', 'utf8');
const homeSource = readFileSync('src/lib/components/ReadingHome.svelte', 'utf8');

test('the main page offers the first book only once the whole library has loaded empty', () => {
  // Keyed on the uid: a re-emitted user object must not restart the listener.
  assert.match(routeSource, /const userId = \$derived\(\$user\?\.uid\);/);
  assert.match(routeSource, /<ReadingHome \{userId\} \/>/);
  // Whole library, not the unfinished subset BookList shows: "no books
  // whatsoever" is the condition.
  assert.match(homeSource, /Database\.getAllBooks\(userId\)/);
  // undefined is the not-yet-loaded sentinel; the button must not flash
  // over a list that is still loading.
  assert.match(homeSource, /allBooks !== undefined && allBooks\.length === 0/);
  assert.match(homeSource, /\{#if libraryEmpty\}[\s\S]*?Add your first book[\s\S]*?\{\/if\}/);
});

test('the first-book button opens the same add-book modal as /me', () => {
  assert.match(homeSource, /import\('\$lib\/components\/NewBookModal\.svelte'\)/);
  assert.match(homeSource, /onclick=\{openFirstBookModal\}/);
  assert.match(homeSource, /<NewBookModal open=\{firstBookModal\} onclose=\{\(\) => \(firstBookModal = false\)\} \{userId\} \/>/);
});
