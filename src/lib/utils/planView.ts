// The to-read page's view model: the visible queue joined from saved plan
// entries and unfinished personal books, the per-row effort inputs, and
// the memoised effort map that position-only changes never invalidate
// (docs/to-read-plan.md, "Reuse and performance boundaries").
import type { ListenerState } from '../firebase/listenerState.ts';
import type { Author } from '../interfaces/author.ts';
import type { Book } from '../interfaces/book.ts';
import type { PlanEntry, PlannedEntry } from '../interfaces/readingPlan.ts';
import { bookAuthors, formatAuthors } from './authors.ts';
import { formatReadingTime } from './format.ts';
import { bookWordsPerPage, paceEditionIds, paceIndex, type PaceBook, type PaceIndex, type WordEstimates } from './paceEstimate.ts';
import { entryEffortFromIndex, orderQueue, type PlanEffort, type QueueRow } from './readingPlan.ts';

export interface PlanRowView {
  id: string;
  kind: 'planned' | 'book';
  // An unfinished book the reader has not positioned yet ("New to your plan").
  implicit: boolean;
  rank: number | null;
  title: string;
  authors: string;
  coverUrl: string;
  pageCount: number | null;
  currentPage: number;
  manualMinutesPerPage: number | null;
  // Unsaved timer progress is not in the forecast; the row says so.
  timerRunning: boolean;
  book: Book | null;
  entry: PlanEntry | null;
}

// Books the reader has not finished, in the Reading list's order, joined
// with the saved entries. A 'book' entry whose book is finished or gone
// stays in the plan document but not on the page.
export function buildPlanRows(
  entries: readonly PlanEntry[],
  readingBooks: readonly Book[],
  authorMap: ReadonlyMap<string, Author> | null,
): PlanRowView[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const books = new Map(readingBooks.map((book) => [book.id, book]));
  const ordered = orderQueue(entries, readingBooks.map((book) => book.id));
  return ordered.map((row) => rowView(row, byId.get(row.id) ?? null, books.get(row.id) ?? null, authorMap));
}

function rowView(
  row: QueueRow,
  entry: PlanEntry | null,
  book: Book | null,
  authorMap: ReadonlyMap<string, Author> | null,
): PlanRowView {
  if (row.kind === 'planned') {
    if (entry === null || entry.kind !== 'planned') throw new Error(`Planned row ${row.id} has no planned entry.`);
    return {
      id: row.id,
      kind: 'planned',
      implicit: false,
      rank: row.rank,
      title: entry.title,
      authors: formatAuthors(entry.authors.map((author) => ({ name: author.name }))),
      coverUrl: entry.coverUrl,
      pageCount: entry.pageCount,
      currentPage: 0,
      manualMinutesPerPage: entry.manualMinutesPerPage,
      timerRunning: false,
      book: null,
      entry,
    };
  }
  if (book === null) throw new Error(`Book row ${row.id} has no unfinished book.`);
  const authors = bookAuthors(book, authorMap);
  return {
    id: row.id,
    kind: 'book',
    implicit: row.rank === null,
    rank: row.rank,
    title: book.title,
    authors: authors === null ? '' : formatAuthors(authors),
    coverUrl: book.coverUrl,
    pageCount: book.pageCount,
    currentPage: book.currentPage,
    manualMinutesPerPage: entry?.manualMinutesPerPage ?? null,
    timerRunning: book.activeTimer !== null,
    book,
    entry,
  };
}

// ---------------------------------------------------------------------------
// Effort map, memoised by the inputs that change effort. Ranks are not
// among them, so a drag recomputes nothing here.

export interface EffortCacheEntry {
  signature: string;
  effort: PlanEffort;
}

function paceBookFor(row: PlanRowView): PaceBook & { authorIds: string[] } {
  if (row.book !== null) {
    return {
      id: row.book.id,
      authorIds: row.book.authorIds ?? [],
      fiction: row.book.fiction,
      pagesRead: row.book.pagesRead,
      timeRead: row.book.timeRead,
      editionId: row.book.editionId,
      pageCount: row.book.pageCount,
    };
  }
  const entry = row.entry as PlannedEntry;
  return {
    id: row.id,
    authorIds: entry.authors.flatMap((author) => (author.id === null ? [] : [author.id])),
    fiction: entry.fiction,
    pagesRead: 0,
    timeRead: 0,
    editionId: entry.catalogLink?.editionId ?? null,
    pageCount: entry.pageCount,
  };
}

// Editions whose Word Counter estimates the plan's paces can use.
export function planEditionIds(rows: readonly PlanRowView[], library: readonly PaceBook[]): string[] {
  return paceEditionIds(rows.map(paceBookFor), library);
}

export function effortSignature(row: PlanRowView, librarySignature: string, estimates: WordEstimates): string {
  const pace = paceBookFor(row);
  return [
    row.pageCount, row.currentPage, row.manualMinutesPerPage,
    pace.pagesRead, pace.timeRead, pace.fiction, pace.authorIds.join('|'),
    bookWordsPerPage(pace, estimates), librarySignature,
  ].join('\0');
}

// The library's pace evidence in one string: any change to it can change
// every borrowed pace.
export function librarySignature(library: readonly PaceBook[], estimates: WordEstimates): string {
  return library.map((book) => `${book.id}:${book.pagesRead}:${book.timeRead}:${book.fiction}:${(book.authorIds ?? []).join(',')}:${bookWordsPerPage(book, estimates)}`).join('\u0001');
}

// Returns a map holding the previous entry wherever its signature is
// unchanged, and a fresh effort otherwise. `computed` counts the fresh
// ones, so a test can prove a rank change computes zero.
export function updateEffortMap(
  previous: ReadonlyMap<string, EffortCacheEntry>,
  rows: readonly PlanRowView[],
  library: readonly PaceBook[],
  estimates: WordEstimates,
): { map: Map<string, EffortCacheEntry>; computed: number } {
  const libraryKey = librarySignature(library, estimates);
  const map = new Map<string, EffortCacheEntry>();
  let index: PaceIndex | undefined;
  let computed = 0;
  for (const row of rows) {
    const signature = effortSignature(row, libraryKey, estimates);
    const cached = previous.get(row.id);
    if (cached !== undefined && cached.signature === signature) {
      map.set(row.id, cached);
      continue;
    }
    computed += 1;
    index ??= paceIndex(library, estimates);
    map.set(row.id, {
      signature,
      effort: entryEffortFromIndex({
        ...paceBookFor(row),
        pageCount: row.pageCount,
        currentPage: row.currentPage,
        manualMinutesPerPage: row.manualMinutesPerPage,
      }, index),
    });
  }
  return { map, computed };
}

// ---------------------------------------------------------------------------
// Copy

export function formatFullDate(date: Date): string {
  return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

export function formatMonth(date: Date): string {
  return date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

export function formatHours(minutes: number): string {
  return formatReadingTime(minutes);
}

export function formatPace(minutesPerPage: number): string {
  return `${minutesPerPage.toFixed(1)} min/page`;
}

export function effortSourceLabel(effort: PlanEffort): string {
  switch (effort.source) {
    case 'manual': return 'Your estimate';
    case 'own': return 'Your pace on this book';
    case 'words': return 'Your pace in words on measured books';
    case 'author': return 'Your pace on this author';
    case 'genre': return 'Your pace on similar books';
    case 'library': return 'Your library-wide pace';
    case null: return effort.remainingPages === null ? 'Page count needed' : 'No pace evidence yet';
  }
}

export function moveAnnouncement(title: string, position: number, total: number, finish: Date | null): string {
  const place = `${title} moved to position ${position} of ${total}.`;
  return finish === null ? `${place} No complete finish forecast.` : `${place} Expected finish ${formatMonth(finish)}.`;
}

// The note under the budget about the reading history it averaged
// (getRecentReadingState). A failed listener is not loading: nothing more
// will arrive, so the page must say the budget may be missing sessions.
export function historyNote(state: ListenerState): string | null {
  if (state === undefined) return 'Loading reading history; the budget may still change.';
  if (state === 'failed') {
    return 'Reading history could not be loaded, so the budget may be missing sessions. Reload the page to try again.';
  }
  if (state.hasPendingWrites) return 'A saved session is still waiting for the server; the budget includes it.';
  if (state.fromCache) return 'History shown from this device’s cache; it may be incomplete until the server confirms it.';
  return null;
}

// Whether /to-read still shows "Loading your plan…". It waits for the
// recent sessions only while their listener may still deliver them: once it
// has failed, waiting would show "Loading" for good, so the page renders
// and historyNote says the history could not be loaded.
export function planPageLoading(input: {
  booksLoaded: boolean;
  planLoaded: boolean;
  sessionsLoaded: boolean;
  historyState: ListenerState;
}): boolean {
  if (!input.booksLoaded || !input.planLoaded) return true;
  return !input.sessionsLoaded && input.historyState !== 'failed';
}
