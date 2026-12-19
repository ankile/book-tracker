// Reading pace for a book, in minutes per page, from the best evidence the
// library holds (owner request 2026-09-06). A book with its own sessions
// uses its own pace. A book never read borrows one, coarsest last:
//
//   words   — its edition's words per page, at the reader's minutes per
//             word on their other measured books (owner decision
//             2026-10-08: time left in words wherever the edition carries
//             a Word Counter estimate)
//   author  — the reader's other books sharing an author with it
//   genre   — the reader's other fiction or non-fiction, matching its flag
//   library — every other book the reader has timed
//
// Words come first among borrowed paces: the page-based ones assume every
// book sets the same number of words on a page, which is what a measured
// edition corrects. A measured book or donor counts only on the page count
// its edition was measured on (shared/wordEstimate.ts). Borrowed paces are
// pooled (total minutes over total pages or words, so a long book counts
// for more than a short one) and only from books with both pages and
// minutes on record. The source travels with the number so the UI can say
// how rough the estimate is; null means there is nothing to go on.
import { matchedWordEstimate } from '../../../shared/wordEstimate.ts';
import type { EditionWordEstimate } from '../interfaces/catalog.ts';

export interface PaceBook {
  id: string;
  authorIds?: string[];
  fiction: boolean | null;
  pagesRead: number;
  timeRead: number;
  // The catalog edition and page count a Word Counter estimate must match;
  // absent on books the words tier cannot apply to.
  editionId?: string | null;
  pageCount?: number | null;
}

export type PaceSource = 'own' | 'words' | 'author' | 'genre' | 'library';

export type WordEstimates = ReadonlyMap<string, EditionWordEstimate>;
const NO_ESTIMATES: WordEstimates = new Map();

// Words per page of the book's edition, when it was measured on the book's
// page count.
export function bookWordsPerPage(book: PaceBook, estimates: WordEstimates): number | null {
  if (book.editionId === undefined || book.editionId === null ||
      book.pageCount === undefined || book.pageCount === null) return null;
  return matchedWordEstimate(estimates.get(book.editionId), book.pageCount)?.wordsPerPage ?? null;
}

export interface Pace {
  minutesPerPage: number;
  source: PaceSource;
}

function timed(book: PaceBook): boolean {
  return book.pagesRead > 0 && book.timeRead > 0;
}

// Editions whose Word Counter estimates these paces can use: untimed targets
// that can borrow a word-based pace, and every timed book that could lend one.
// When no untimed target has a linked edition and page count, the words tier
// is never consulted and no edition needs to be read.
export function paceEditionIds(targets: readonly PaceBook[], library: readonly PaceBook[]): string[] {
  const untimedMeasured = targets.filter(
    (book) => !timed(book) && book.editionId !== undefined && book.editionId !== null
      && book.pageCount !== undefined && book.pageCount !== null,
  );
  if (untimedMeasured.length === 0) return [];
  const ids = [...untimedMeasured, ...library.filter(timed)].map((book) => book.editionId);
  return [...new Set(ids.flatMap((id) => (id === undefined || id === null ? [] : [id])))].sort();
}

// The library's borrowed-pace pools, built once per library snapshot so a
// list of untimed books costs one pass over the library rather than one per
// book. Only timed books lend a pace, so an untimed book is never in a pool
// of its own; a timed copy of it (another snapshot of the same document) is
// taken back out when it is paced.
interface Pool { amount: number; minutes: number }
export interface PaceIndex {
  estimates: WordEstimates;
  donors: PaceBook[];
  position: ReadonlyMap<string, number>;
  byAuthor: ReadonlyMap<string, number[]>;
  genre: ReadonlyMap<boolean, Pool>;
  library: Pool;
  words: Pool;
}

export function paceIndex(library: readonly PaceBook[], estimates: WordEstimates = NO_ESTIMATES): PaceIndex {
  const donors: PaceBook[] = [];
  const position = new Map<string, number>();
  const byAuthor = new Map<string, number[]>();
  const genre = new Map<boolean, Pool>([[true, { amount: 0, minutes: 0 }], [false, { amount: 0, minutes: 0 }]]);
  const pool = { amount: 0, minutes: 0 };
  const words = { amount: 0, minutes: 0 };
  for (const book of library) {
    if (!timed(book)) continue;
    const at = donors.push(book) - 1;
    position.set(book.id, at);
    for (const authorId of book.authorIds ?? []) {
      const lenders = byAuthor.get(authorId);
      if (lenders === undefined) byAuthor.set(authorId, [at]);
      else lenders.push(at);
    }
    pool.amount += book.pagesRead;
    pool.minutes += book.timeRead;
    if (book.fiction !== null) {
      const shelf = genre.get(book.fiction)!;
      shelf.amount += book.pagesRead;
      shelf.minutes += book.timeRead;
    }
    const wordsPerPage = bookWordsPerPage(book, estimates);
    if (wordsPerPage !== null) {
      words.amount += book.pagesRead * wordsPerPage;
      words.minutes += book.timeRead;
    }
  }
  return { estimates, donors, position, byAuthor, genre, library: pool, words };
}

function rate(pool: Pool, without: Pool | null): number | null {
  const amount = pool.amount - (without?.amount ?? 0);
  return amount > 0 ? (pool.minutes - (without?.minutes ?? 0)) / amount : null;
}

export function indexedPace(book: PaceBook, index: PaceIndex): Pace | null {
  if (timed(book)) return { minutesPerPage: book.timeRead / book.pagesRead, source: 'own' };
  const selfAt = index.position.get(book.id);
  const self = selfAt === undefined ? null : index.donors[selfAt];
  const pages = (donor: PaceBook | null): Pool | null =>
    donor === null ? null : { amount: donor.pagesRead, minutes: donor.timeRead };
  const wordsPerPage = bookWordsPerPage(book, index.estimates);
  if (wordsPerPage !== null) {
    const selfWords = self === null ? null : bookWordsPerPage(self, index.estimates);
    const minutesPerWord = rate(index.words, self === null || selfWords === null
      ? null
      : { amount: self.pagesRead * selfWords, minutes: self.timeRead });
    if (minutesPerWord !== null) return { minutesPerPage: wordsPerPage * minutesPerWord, source: 'words' };
  }
  // Lenders sharing any author, each once and in library order.
  const lenders = new Set<number>();
  for (const authorId of book.authorIds ?? []) {
    for (const at of index.byAuthor.get(authorId) ?? []) if (at !== selfAt) lenders.add(at);
  }
  const byAuthor: Pool = { amount: 0, minutes: 0 };
  for (const at of [...lenders].sort((a, b) => a - b)) {
    byAuthor.amount += index.donors[at].pagesRead;
    byAuthor.minutes += index.donors[at].timeRead;
  }
  const authorPace = rate(byAuthor, null);
  if (authorPace !== null) return { minutesPerPage: authorPace, source: 'author' };
  if (book.fiction !== null) {
    const byGenre = rate(index.genre.get(book.fiction)!, self?.fiction === book.fiction ? pages(self) : null);
    if (byGenre !== null) return { minutesPerPage: byGenre, source: 'genre' };
  }
  const byLibrary = rate(index.library, pages(self));
  return byLibrary === null ? null : { minutesPerPage: byLibrary, source: 'library' };
}

export function paceFor(
  book: PaceBook,
  library: readonly PaceBook[],
  estimates: WordEstimates = NO_ESTIMATES,
): Pace | null {
  return indexedPace(book, paceIndex(library, estimates));
}

export function minutesLeft(book: { currentPage: number; pageCount: number }, pace: Pace): number {
  return Math.round(Math.max(0, book.pageCount - book.currentPage) * pace.minutesPerPage);
}

// The tooltip for a borrowed pace; an own pace needs none.
export function paceNote(pace: Pace, book: { fiction: boolean | null }): string | null {
  switch (pace.source) {
    case 'own': return null;
    case 'words': return 'Estimated from this edition\'s words per page and your reading speed in words on other measured books';
    case 'author': return 'Estimated from your pace on other books by this author';
    case 'genre': return `Estimated from your pace on other ${book.fiction ? 'fiction' : 'non-fiction'}`;
    case 'library': return 'Estimated from your average pace across your library';
  }
}
