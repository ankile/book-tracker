import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase/firestore';
import {
  applyCatalogFill,
  applyIsbnFill,
  bookDeletionPolicy,
  executeBookWrite,
  fillMissingItems,
  fillMissingPageCount,
  fillMissingText,
  MAX_BOOK_AUTHORS,
  prepareBookWrite,
  type BookWriter,
} from '../src/lib/utils/bookForm.ts';
import type { Author, AuthorChip } from '../src/lib/interfaces/author.ts';
import type { Book } from '../src/lib/interfaces/book.ts';
import type { TimerV2 } from '../shared/timeTracking.ts';
import { EMPTY_METADATA } from '../src/lib/utils/bookMetadata.ts';
import { editableBookAuthorChips } from '../src/lib/utils/authors.ts';

const baseBook = {
  id: 'book',
  title: 'Book',
  authorIds: ['missing'],
  currentPage: 5,
  pageCount: 100,
  isbn: '',
  finished: false,
} as Book;

function prepare(authorChips: AuthorChip[]) {
  return prepareBookWrite({
    userId: 'user',
    book: baseBook,
    authorChips,
    title: ' Book ',
    pageCount: 100,
    currentPage: 5,
    isbn: '',
    metadata: EMPTY_METADATA,
  });
}

test('book form caps the ISBN at the rules limit and trims it', () => {
  const chips: AuthorChip[] = [];
  const long = prepareBookWrite({
    userId: 'user', book: null, authorChips: chips, title: 'Book', pageCount: 100, currentPage: 0,
    isbn: 'ISBN 978-0-316-76948-8 (hardcover)', metadata: EMPTY_METADATA,
  });
  assert.equal(long.valid, false);
  assert.match(long.valid ? '' : long.message, /at most 32 characters/);
  const ok = prepareBookWrite({
    userId: 'user', book: null, authorChips: chips, title: 'Book', pageCount: 100, currentPage: 0,
    isbn: '  978-0-316-76948-8  ', metadata: EMPTY_METADATA,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.valid ? ok.write.input.isbn : '', '9780316769488');
});

test('book form normalizes valid ISBNs even without a lookup', () => {
  const result = prepareBookWrite({
    userId: 'user', book: null, authorChips: [], title: 'Book', pageCount: 100, currentPage: 0,
    isbn: '0-316-55634-3', metadata: EMPTY_METADATA,
  });
  assert.ok(result.valid);
  assert.equal(result.write.input.isbn, '9780316556347');
});

test('catalog writes are explicit on add and patch-only on edit', () => {
  const selection = {workId: 'work', editionId: 'edition', matchMethod: 'isbn'} as const;
  const added = prepareBookWrite({
    userId: 'user', book: null, authorChips: [], title: 'Book', pageCount: 100, currentPage: 0,
    isbn: '', metadata: EMPTY_METADATA, catalogSelection: selection,
  });
  assert.ok(added.valid && added.write.kind === 'add');
  assert.deepEqual(added.write.input.catalogLink, selection);

  const unchanged = prepareBookWrite({
    userId: 'user', book: {...baseBook, workId: 'work', editionId: 'edition'} as Book,
    authorChips: [], title: 'Book', pageCount: 100, currentPage: 5,
    isbn: '', metadata: EMPTY_METADATA, catalogSelection: selection,
  });
  assert.ok(unchanged.valid && unchanged.write.kind === 'update');
  assert.equal('catalogLink' in unchanged.write.input, false);

  const repairedAdminLink = prepareBookWrite({
    userId: 'user',
    book: {...baseBook, workId: 'work', editionId: 'edition', matchMethod: 'admin'} as Book,
    authorChips: [], title: 'Book', pageCount: 100, currentPage: 5,
    isbn: '', metadata: EMPTY_METADATA, catalogSelection: selection,
    catalogSelectionTouched: true,
  });
  assert.ok(repairedAdminLink.valid && repairedAdminLink.write.kind === 'update');
  assert.deepEqual(repairedAdminLink.write.input.catalogLink, selection);

  const untouchedAdminLink = prepareBookWrite({
    userId: 'user',
    book: {...baseBook, workId: 'work', editionId: 'edition', matchMethod: 'admin'} as Book,
    authorChips: [], title: 'Book', pageCount: 100, currentPage: 5,
    isbn: '', metadata: EMPTY_METADATA, catalogSelection: selection,
  });
  assert.ok(untouchedAdminLink.valid && untouchedAdminLink.write.kind === 'update');
  assert.equal('catalogLink' in untouchedAdminLink.write.input, false);

  const unlinked = prepareBookWrite({
    userId: 'user', book: {...baseBook, workId: 'work', editionId: 'edition'} as Book,
    authorChips: [], title: 'Book', pageCount: 100, currentPage: 5,
    isbn: '', metadata: EMPTY_METADATA, catalogSelection: null,
  });
  assert.ok(unlinked.valid && unlinked.write.kind === 'update');
  assert.equal(unlinked.write.input.catalogLink, null);
});

test('editing an ISBN-derived link clears the stale link or keeps an exact reselection', () => {
  const originalIsbn = '9780441478125';
  const replacementIsbn = '9780316769488';
  const linked = {
    ...baseBook,
    isbn: originalIsbn,
    workId: 'work',
    editionId: 'edition',
    matchMethod: 'isbn',
  } as Book;
  const storedSelection = {
    workId: 'work', editionId: 'edition', matchMethod: 'catalog-choice',
  } as const;
  const changed = prepareBookWrite({
    userId: 'user', book: linked, authorChips: [], title: 'Book', pageCount: 100,
    currentPage: 5, isbn: replacementIsbn, metadata: EMPTY_METADATA,
    catalogSelection: storedSelection, catalogSelectionIsbn13: originalIsbn,
  });
  assert.ok(changed.valid && changed.write.kind === 'update');
  assert.equal(changed.write.input.catalogLink, null);

  const cleared = prepareBookWrite({
    userId: 'user', book: linked, authorChips: [], title: 'Book', pageCount: 100,
    currentPage: 5, isbn: '', metadata: EMPTY_METADATA,
    catalogSelection: storedSelection, catalogSelectionIsbn13: originalIsbn,
  });
  assert.ok(cleared.valid && cleared.write.kind === 'update');
  assert.equal(cleared.write.input.catalogLink, null);

  const exactReplacement = prepareBookWrite({
    userId: 'user', book: linked, authorChips: [], title: 'Book', pageCount: 100,
    currentPage: 5, isbn: replacementIsbn, metadata: EMPTY_METADATA,
    catalogSelection: {workId: 'new-work', editionId: 'new-edition', matchMethod: 'isbn'},
    catalogSelectionIsbn13: replacementIsbn,
  });
  assert.ok(exactReplacement.valid && exactReplacement.write.kind === 'update');
  assert.deepEqual(exactReplacement.write.input.catalogLink, {
    workId: 'new-work', editionId: 'new-edition', matchMethod: 'isbn',
  });
});

test('book form blocks writes while an unresolved repair chip remains', () => {
  const result = prepare([{
    id: 'missing',
    name: '[Unresolved author] missing',
    unresolved: true,
  }]);

  assert.deepEqual(result, {
    valid: false,
    message: 'Remove each unresolved author and select or create a replacement before saving.',
  });
});

test('book form rejects more shared authors than Rules can verify', () => {
  const result = prepare(Array.from(
    {length: MAX_BOOK_AUTHORS + 1},
    (_, index) => ({id: `author-${index}`, name: `Author ${index}`}),
  ));

  assert.deepEqual(result, {
    valid: false,
    message: `A personal book may reference at most ${MAX_BOOK_AUTHORS} authors.`,
  });
});

test('edit seeding exposes missing, broken, and cyclic ids as write-blocking repair chips', () => {
  const broken: Author = {
    kind: 'person', alternateNames: [], sortName: 'Author',
    id: 'broken', name: 'Broken Author', nameLower: 'broken author',
    retirement: { reason: 'merged', targetId: 'missing-target' },
  };
  const first: Author = {
    kind: 'person', alternateNames: [], sortName: 'Author',
    id: 'first', name: 'First Author', nameLower: 'first author',
    retirement: { reason: 'merged', targetId: 'second' },
  };
  const second: Author = {
    kind: 'person', alternateNames: [], sortName: 'Author',
    id: 'second', name: 'Second Author', nameLower: 'second author',
    retirement: { reason: 'merged', targetId: 'first' },
  };
  const seeded = editableBookAuthorChips(
    { authorIds: ['missing', 'broken', 'first'] },
    [broken, first, second],
  );

  assert.deepEqual(seeded.chips, [
    { id: 'missing', name: '[Unresolved author] missing', unresolved: true },
    { id: 'broken', name: '[Unresolved author] Broken Author', unresolved: true },
    { id: 'first', name: '[Unresolved author] First Author', unresolved: true },
  ]);
  assert.equal(prepare(seeded.chips).valid, false);
});

test('removing an unresolved chip and selecting a replacement enables the update', async () => {
  const result = prepare([{ id: 'replacement', name: 'Replacement Author' }]);
  assert.ok(result.valid);

  const calls: unknown[] = [];
  const writer: BookWriter = {
    addBook: async (input) => { calls.push({ kind: 'add', input }); },
    updateBook: async (input) => { calls.push({ kind: 'update', input }); },
  };
  await executeBookWrite(writer, result.write);

  assert.equal(result.write.kind, 'update');
  assert.deepEqual(calls, [{ kind: 'update', input: {
    userId: 'user',
    bookId: 'book',
    authorChips: [{ id: 'replacement', name: 'Replacement Author' }],
    title: 'Book',
    pageCount: 100,
    currentPage: 5,
    previouslyFinished: false,
    pageCountClampFrom: null,
    isbn: '',
    metadata: EMPTY_METADATA,
} }]);
});

function preparePageCountEdit(book: Book, pageCount: number | null | undefined) {
  return prepareBookWrite({
    userId: 'user',
    book,
    authorChips: [{ id: 'author', name: 'Author' }],
    title: book.title,
    pageCount,
    currentPage: book.currentPage,
    isbn: book.isbn,
    metadata: EMPTY_METADATA,
  });
}

test('ISBN lookup fills missing book fields without overwriting existing ones', () => {
  assert.equal(fillMissingText('Entered title', 'Lookup title'), 'Entered title');
  assert.equal(fillMissingText('   ', 'Lookup title'), 'Lookup title');
  assert.deepEqual(fillMissingItems(['Entered author'], ['Lookup author']), ['Entered author']);
  assert.deepEqual(fillMissingItems([], ['Lookup author']), ['Lookup author']);
  assert.equal(fillMissingPageCount(320, [393, 400]), 320);
  assert.equal(fillMissingPageCount(undefined, [undefined, 393, 400]), 393);
  assert.equal(fillMissingPageCount(null, [undefined, undefined]), null);
});

test('shrinking below an inflated current page prepares an atomic page correction', () => {
  const book = {
    ...baseBook,
    authorIds: ['author'],
    currentPage: 350,
    currentPageUpdateId: 'prior-reading',
    pageCount: 400,
    finished: false,
  } as Book;
  const result = preparePageCountEdit(book, 320);
  assert.ok(result.valid);
  assert.equal(result.write.kind, 'update');
  assert.equal(result.write.input.pageCount, 320);
  assert.equal(result.write.input.currentPage, 320);
  assert.equal(result.write.input.pageCountClampFrom, 350);
  // The clamp finishes the book, so updateBook stamps finishedAt.
  assert.equal(result.write.input.previouslyFinished, false);
});

test('shrinking a finished book prepares the same explicit correction', () => {
  const book = {
    ...baseBook,
    authorIds: ['author'],
    currentPage: 350,
    currentPageUpdateId: 'prior-reading',
    pageCount: 350,
    finished: true,
  } as Book;
  const result = preparePageCountEdit(book, 320);
  assert.ok(result.valid);
  assert.equal(result.write.kind, 'update');
  assert.equal(result.write.input.currentPage, 320);
  assert.equal(result.write.input.pageCountClampFrom, 350);
  // Already finished: the stored stamp must survive this edit.
  assert.equal(result.write.input.previouslyFinished, true);
});

test('a title-only edit repairs legacy progress already beyond the unchanged page count', () => {
  const book = {
    ...baseBook,
    authorIds: ['author'],
    title: 'Old title',
    currentPage: 350,
    currentPageUpdateId: 'prior-reading',
    pageCount: 320,
    finished: false,
  } as Book;
  const result = prepareBookWrite({
    userId: 'user',
    book,
    authorChips: [{id: 'author', name: 'Author'}],
    title: 'New title',
    pageCount: 320,
    currentPage: 350,
    isbn: book.isbn,
    metadata: EMPTY_METADATA,
  });

  assert.ok(result.valid);
  assert.equal(result.write.kind, 'update');
  assert.equal(result.write.input.pageCount, 320);
  assert.equal(result.write.input.currentPage, 320);
  assert.equal(result.write.input.pageCountClampFrom, 350);
  assert.equal(result.write.input.previouslyFinished, false);
});

test('unchanged, growing, and non-clamping page counts preserve progress', () => {
  for (const pageCount of [100, 200, 50]) {
    const result = preparePageCountEdit({
      ...baseBook,
      authorIds: ['author'],
      currentPageUpdateId: 'prior-reading',
    } as Book, pageCount);
    assert.ok(result.valid);
    assert.equal(result.write.kind, 'update');
    assert.equal(result.write.input.currentPage, 5);
    assert.equal(result.write.input.pageCountClampFrom, null);
  }
});

test('page-count edits still reject missing, non-positive, and fractional counts', () => {
  for (const pageCount of [null, undefined, 0, -1, 100.5]) {
    assert.equal(preparePageCountEdit(baseBook, pageCount).valid, false);
  }
  assert.equal(preparePageCountEdit({
    ...baseBook,
    currentPage: 5.5,
  } as Book, 5).valid, false);
});

test('a concurrently repaired author with the same id is no longer blocked', () => {
  const result = prepare([{ id: 'missing', name: 'Restored Author' }]);
  assert.equal(result.valid, true);
});

test('a book can be deleted only without a timer, local timers included', () => {
  assert.deepEqual(bookDeletionPolicy(null), { allowed: true });
  const v2 = (state: TimerV2['state']): TimerV2 => ({
    version: 2,
    timerId: 'timer',
    operationId: 'operation',
    connection: { provider: 'none', revision: 'revision' },
    state,
    start: '2026-08-24T12:00:00.000Z',
    claimedAt: 1,
    remote: null,
    queueId: null,
    errorCode: null,
  });
  const guidance = (timer: Book['activeTimer']) => {
    const policy = bookDeletionPolicy(timer);
    assert.equal(policy.allowed, false);
    return policy.allowed ? null : policy.guidance;
  };
  assert.equal(guidance(v2('local')),
    'Stop this book\'s timer before deleting it, so its reading time is saved.');
  assert.equal(guidance({ start: '2026-08-24T12:00:00.000Z' }), guidance(v2('local')));
  assert.equal(guidance(v2('remote')),
    'Stop this book\'s timer before deleting it, so the remote timer is not left running.');
  assert.equal(guidance({ entryId: 42, start: '2026-08-24T12:00:00.000Z' }), guidance(v2('remote')));
  assert.equal(guidance(v2('starting')),
    'Wait for the timer start to finish. If it stalls, resolve the start before deleting this book.');
  assert.equal(guidance({
    state: 'starting',
    operationId: 'operation',
    start: '2026-08-24T12:00:00.000Z',
    claimedAt: Timestamp.fromMillis(1),
  }), guidance(v2('starting')));
  assert.equal(guidance(v2('stopping')),
    'This timer stop is queued. Reconnect and wait for it to finish before deleting the book.');
  assert.equal(guidance(v2('outcome-unknown')),
    'Check Toggl, stop or delete any timer created there, then clear the unresolved timer before deleting this book.');
});

test('applyCatalogFill fills missing fields, caps authors with a truncation notice, and preserves entered values', () => {
  const existingAuthor: Author = {
    id: 'a-1', name: 'Author One', nameLower: 'author one', alternateNames: [], sortName: 'One', kind: 'person',
  };
  const manyAuthors = Array.from({ length: MAX_BOOK_AUTHORS + 2 }, (_, i) => ({
    authorId: `cat-${i + 1}`,
    canonicalName: i === 0 ? 'Author One' : `Author ${i + 1}`,
    sortName: `${i + 1}`,
    kind: 'person' as const,
  }));
  const result = {
    workId: 'w-1',
    editionId: 'e-1',
    confidence: 'exact-edition' as const,
    reason: 'ISBN match',
    work: {
      workId: 'w-1',
      canonicalTitle: 'Work Title',
      alternateTitles: [],
      authorIds: manyAuthors.map((a) => a.authorId),
      authors: manyAuthors,
      coverUrl: 'https://covers.example/work.jpg',
      subjects: ['History'],
      fiction: false,
      language: 'no',
      status: 'active' as const,
      mergedFrom: [],
    },
    edition: {
      editionId: 'e-1',
      workId: 'w-1',
      isbn13: '9780441478125',
      title: 'Edition Title',
      publisher: 'Edition Press',
      publishedDate: '2024',
      language: 'en',
      translatorNames: [],
      format: 'full' as const,
      suggestedPageCount: 320,
      coverUrl: 'https://covers.example/edition.jpg',
    },
  };

  const blank = applyCatalogFill(
    { title: '', authorChips: [], pageCount: undefined, metadata: { ...EMPTY_METADATA } },
    result,
    [existingAuthor],
  );
  assert.equal(blank.title, 'Edition Title');
  assert.equal(blank.pageCount, 320);
  assert.equal(blank.authorChips.length, MAX_BOOK_AUTHORS);
  assert.equal(blank.authorChips[0]?.id, 'a-1');
  assert.match(blank.truncatedAuthorsMessage ?? '', /first 6 were copied/);
  assert.deepEqual(blank.metadata, {
    coverUrl: 'https://covers.example/edition.jpg',
    publisher: 'Edition Press',
    publishedDate: '2024',
    subjects: ['History'],
    fiction: false,
    language: 'en',
  });

  // Already-entered fields and authors are kept untouched, with no truncation notice.
  const preset = applyCatalogFill(
    {
      title: 'My Title',
      authorChips: [{ id: 'a-1', name: 'Author One' }],
      pageCount: 250,
      metadata: { ...EMPTY_METADATA, coverUrl: 'https://mine/c.jpg', fiction: true, language: 'de' },
    },
    result,
    [existingAuthor],
  );
  assert.equal(preset.title, 'My Title');
  assert.equal(preset.pageCount, 250);
  assert.equal(preset.authorChips.length, 1);
  assert.equal(preset.truncatedAuthorsMessage, null);
  assert.equal(preset.metadata.coverUrl, 'https://mine/c.jpg');
  assert.equal(preset.metadata.fiction, true);
  assert.equal(preset.metadata.language, 'de');
});

test('applyIsbnFill returns null when all sources miss and fills missing fields with source fallbacks', () => {
  const emptyDraft = { title: '', authorChips: [], pageCount: undefined, metadata: { ...EMPTY_METADATA } };
  assert.equal(applyIsbnFill(emptyDraft, { openLibrary: null, google: null, nb: null }, []), null);

  const filled = applyIsbnFill(
    emptyDraft,
    {
      openLibrary: {
        title: 'Dune',
        authorNames: ['Frank Herbert'],
        pageCount: undefined,
        coverUrl: 'https://ol.example/m.jpg',
        publisher: 'Chilton',
        publishedDate: '1965',
        subjects: ['Science fiction'],
        fiction: true,
        language: '',
      },
      google: {
        title: 'Dune (Google)',
        authorNames: ['Frank Herbert'],
        pageCount: 412,
        coverUrl: 'https://google.example/m.jpg',
        publisher: 'Ace',
        publishedDate: '1990',
        subjects: ['Fiction'],
        fiction: true,
        language: 'en',
      },
      nb: null,
    },
    [],
  );
  assert.ok(filled);
  assert.equal(filled.title, 'Dune');
  assert.equal(filled.pageCount, 412);
  assert.equal(filled.authorChips[0]?.name, 'Frank Herbert');
  assert.equal(filled.metadata.coverUrl, 'https://google.example/m.jpg');
  assert.equal(filled.metadata.publisher, 'Chilton');
  assert.equal(filled.metadata.language, 'en');
});
