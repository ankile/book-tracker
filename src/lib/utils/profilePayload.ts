import type { Author } from '../interfaces/author.ts';
import type { Momentum, ProfilePayload, ProfileRecords } from '../interfaces/profile.ts';
import type { BookUpdateView } from '../interfaces/reading.ts';
import { effectiveBookAuthorIds, readableBookAuthorIds, type AuthorshipBookView } from './authors.ts';
import {
  booksInReadingTime,
  inReadingZone,
  readingDayEndIn,
  sessionsInReadingTime,
  type ReadingZone,
} from './readingZones.ts';
import { buildBookTimelines, computeMomentum, computeSuperlatives, type SuperlativeBookView } from './sessions.ts';
import { aggregateSessionsByDay, buildProfilePayload, type YearBookView } from './stats.ts';

// What the published statistics read of a book.
export type ProfileBookView = AuthorshipBookView & Omit<YearBookView, 'authorIds'> & SuperlativeBookView;

// The published profile's statistics, from the reader's library. /me draws
// its own tiles from the same pieces, and the publisher (profilePublisher.ts)
// calls libraryProfilePayload from every other page, so the public copy is
// the same whichever page wrote it.

// Analytics need a total authorIds array. Legacy books derive it only from
// their authoritative embedded author records; a lone legacy name has no
// stable author identity and therefore contributes no author id.
//
// Aggregate counts retain a raw dangling id instead of undercounting; named
// analytics such as the leaderboard omit it because there is no selectable
// author row to supply a name.
export function analyticsBooksOf<T extends AuthorshipBookView>(
  books: readonly T[],
  authors: readonly Author[] | undefined,
): Array<T & { authorIds: string[] }> {
  const authorMap = new Map((authors ?? []).map((author) => [author.id, author]));
  return books.map((book) => ({
    ...book,
    authorIds: authors === undefined
      ? effectiveBookAuthorIds(book)
      : readableBookAuthorIds(book, authorMap),
  }));
}

const sessionsByBookIds = new WeakMap<readonly BookUpdateView[], { idKey: string; result: readonly BookUpdateView[] }>();

// A deleted book's sessions are removed a moment later, by the server
// (the deletebookupdates trigger). The statistics leave them out at once,
// so what is published does not depend on a pass outliving that trigger.
// Memoized on (sessions ref, sorted book IDs) so editing a book's pages or
// timer returns the same array reference and does not re-run downstream
// session analytics.
export function sessionsOfBooks<S extends BookUpdateView>(
  sessions: readonly S[],
  books: readonly { id: string }[],
): readonly S[] {
  const idKey = books.map((book) => book.id).sort().join('\0');
  const cached = sessionsByBookIds.get(sessions);
  if (cached !== undefined && cached.idKey === idKey) return cached.result as readonly S[];
  const ids = new Set(books.map((book) => book.id));
  const result: readonly S[] = Object.freeze(sessions.filter((session) => ids.has(session.book.id)));
  sessionsByBookIds.set(sessions, { idKey, result });
  return result;
}

// What of the records is published: no titles and no dates of sessions.
export function publishedRecords(
  momentum: Momentum | null,
  superlatives: ReturnType<typeof computeSuperlatives>,
): ProfileRecords | null {
  if (!superlatives) return null;
  return {
    momentum,
    superlatives: {
      biggestDay: superlatives.biggestDay,
      longestSession: superlatives.longestSession
        ? { minutes: superlatives.longestSession.minutes }
        : null,
      medianSessionMinutes: superlatives.medianSessionMinutes,
      fastestFinish: superlatives.fastestFinish
        ? {
            days: superlatives.fastestFinish.days,
            pageCount: superlatives.fastestFinish.pageCount,
          }
        : null,
    },
  };
}

// Momentum as of the end of the reading day: the same value on every
// device all day, with today's reading counted. It measures elapsed time,
// so it reads the sessions as they are, not on the reading clock.
export function momentumOn(
  sessions: readonly BookUpdateView[],
  zones: readonly ReadingZone[],
  now: Date,
): Momentum | null {
  return computeMomentum(sessions, readingDayEndIn(now, zones));
}

// The date the statistics are computed as of, on the reading clock
// (buildProfilePayload's `now`).
export function statisticsDate(zones: readonly ReadingZone[], now: Date): Date {
  return inReadingZone(readingDayEndIn(now, zones), zones);
}

export function libraryProfilePayload(
  books: readonly ProfileBookView[],
  history: readonly BookUpdateView[],
  authors: readonly Author[],
  zones: readonly ReadingZone[],
  now: Date,
): ProfilePayload {
  const analyticsBooks = analyticsBooksOf(booksInReadingTime(books, zones), authors);
  const sessions = sessionsOfBooks(history, books);
  const days = sessionsInReadingTime(sessions, zones);
  const superlatives = computeSuperlatives(days, analyticsBooks, buildBookTimelines(days));
  return buildProfilePayload(
    analyticsBooks,
    aggregateSessionsByDay(days),
    publishedRecords(momentumOn(sessions, zones, now), superlatives),
    statisticsDate(zones, now),
  );
}
