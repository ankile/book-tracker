import { effectiveLanguage } from '../../../shared/language.ts';
import type { Author, AuthorChip } from '../interfaces/author.ts';
import type { Book } from '../interfaces/book.ts';
import type { CatalogSearchResult, CatalogSelection } from '../interfaces/catalog.ts';
import type { BookMetadata } from '../interfaces/metadata.ts';
import { resolveChip } from './authors.ts';
import { selectLookupMetadata } from './bookMetadata.ts';
import { normalizeIsbn } from './isbn.ts';
import type { IsbnSources } from './isbnLookup.ts';
import { validateBookPages, validateBookTitle } from './validation.ts';

interface BookWriteBase {
  userId: string;
  authorChips: AuthorChip[];
  title: string;
  pageCount: number;
  currentPage: number;
  isbn: string;
  metadata: BookMetadata;
}

export type CatalogLinkWrite = CatalogSelection | null;

interface AddBookWriteInput extends BookWriteBase {
  catalogLink: CatalogLinkWrite;
}

interface UpdateBookWriteInput extends BookWriteBase {
  bookId: string;
  // The stored flag before this edit, so finishedAt is stamped only when
  // the edit is what finishes the book (a shrunk page count can).
  previouslyFinished: boolean;
  pageCountClampFrom: number | null;
  catalogLink?: CatalogLinkWrite;
}

export type PreparedBookWrite =
  | { kind: 'add'; input: AddBookWriteInput }
  | { kind: 'update'; input: UpdateBookWriteInput };

export type PreparedBookWriteResult =
  | { valid: true; write: PreparedBookWrite }
  | { valid: false; message: string };

// Firestore Rules verify every referenced shared author. Six keeps the
// book write within the Rules document-access and expression budgets.
export const MAX_BOOK_AUTHORS = 6;

export interface BookWriter {
  addBook(input: AddBookWriteInput): Promise<void>;
  updateBook(input: UpdateBookWriteInput): Promise<void>;
}

export type BookDeletionPolicy =
  | { allowed: true }
  | { allowed: false; guidance: string };

export function fillMissingText(currentText: string, lookupText: string): string {
  return currentText.trim() === '' ? lookupText : currentText;
}

export function fillMissingItems<T>(currentItems: T[], lookupItems: T[]): T[] {
  return currentItems.length === 0 ? lookupItems : currentItems;
}

export function fillMissingPageCount(
  currentPageCount: number | null | undefined,
  lookupPageCounts: readonly (number | undefined)[],
): number | null | undefined {
  if (currentPageCount !== null && currentPageCount !== undefined) return currentPageCount;
  return lookupPageCounts.find((pageCount) => pageCount !== undefined) ?? currentPageCount;
}

// The rules refuse deleting a book while it has any timer, so every timer
// must be stopped or resolved first; the guidance says how for each state.
export function bookDeletionPolicy(activeTimer: Book['activeTimer']): BookDeletionPolicy {
  if (activeTimer === null) return { allowed: true };
  const state = 'state' in activeTimer
    ? activeTimer.state
    : activeTimer.entryId === undefined ? 'local' : 'remote';
  return { allowed: false, guidance: DELETION_GUIDANCE[state] };
}

const DELETION_GUIDANCE = {
  local: 'Stop this book\'s timer before deleting it, so its reading time is saved.',
  remote:
    'Stop this book\'s timer before deleting it, so the remote timer is not left running.',
  starting:
    'Wait for the timer start to finish. If it stalls, resolve the start before deleting this book.',
  stopping:
    'This timer stop is queued. Reconnect and wait for it to finish before deleting the book.',
  'outcome-unknown':
    'Check Toggl, stop or delete any timer created there, then clear the unresolved timer before deleting this book.',
} as const;

// Mirrors the rules cap on `isbn` (validBookShape); the modal closes
// optimistically, so a rules denial here would discard the whole edit
// behind a generic banner instead of a field message.
const MAX_ISBN_LENGTH = 32;

export function prepareBookWrite({
  userId,
  book,
  authorChips,
  title,
  pageCount,
  currentPage,
  isbn,
  metadata,
  catalogSelection,
  catalogSelectionTouched = false,
  catalogSelectionIsbn13 = null,
}: {
  userId: string;
  book: Book | null;
  authorChips: AuthorChip[];
  title: string;
  pageCount: number | null | undefined;
  currentPage: number | null | undefined;
  isbn: string;
  metadata: BookMetadata;
  catalogSelection?: CatalogSelection | null;
  catalogSelectionTouched?: boolean;
  catalogSelectionIsbn13?: string | null;
}): PreparedBookWriteResult {
  if (authorChips.length > MAX_BOOK_AUTHORS) {
    return {
      valid: false,
      message: `A personal book may reference at most ${MAX_BOOK_AUTHORS} authors.`,
    };
  }
  if (authorChips.some((chip) => chip.id !== null && 'unresolved' in chip)) {
    return {
      valid: false,
      message: 'Remove each unresolved author and select or create a replacement before saving.',
    };
  }

  const titleResult = validateBookTitle(title);
  if (!titleResult.valid) return titleResult;
  const trimmedIsbn = isbn.trim();
  if (trimmedIsbn.length > MAX_ISBN_LENGTH) {
    return {
      valid: false,
      message: `ISBN must be at most ${MAX_ISBN_LENGTH} characters — enter just the number.`,
    };
  }
  const pageCountResult = book === null
    ? null
    : validateBookPages({ pageCount, currentPage: 0 });
  if (pageCountResult !== null && !pageCountResult.valid) return pageCountResult;
  const storedPageResult = book === null
    ? null
    : validateBookPages({
      pageCount: Number.MAX_SAFE_INTEGER,
      currentPage: book.currentPage,
    });
  if (storedPageResult !== null && !storedPageResult.valid) return storedPageResult;
  const editCurrentPage = book === null || pageCountResult === null
    ? currentPage
    : Math.min(book.currentPage, pageCountResult.pageCount);
  const pages = validateBookPages({ pageCount, currentPage: editCurrentPage });
  if (!pages.valid) return pages;

  const normalizedIsbn = normalizeIsbn(trimmedIsbn);
  const input: BookWriteBase = {
    userId,
    authorChips,
    title: titleResult.title,
    pageCount: pages.pageCount,
    currentPage: pages.currentPage,
    isbn: normalizedIsbn ?? trimmedIsbn,
    metadata,
  };
  const isbnDerivedLinkChanged = book !== null && book.matchMethod === 'isbn' &&
    normalizeIsbn(book.isbn) !== normalizedIsbn && !catalogSelectionTouched &&
    catalogSelectionIsbn13 !== normalizedIsbn;
  const effectiveCatalogSelection = isbnDerivedLinkChanged ? null : catalogSelection;
  const sameCatalogLink = book !== null && effectiveCatalogSelection !== undefined &&
    book.workId === effectiveCatalogSelection?.workId &&
    book.editionId === (effectiveCatalogSelection?.editionId ?? null) &&
    (!catalogSelectionTouched || book.matchMethod === effectiveCatalogSelection?.matchMethod);
  return book === null
    ? {
      valid: true,
      write: {kind: 'add', input: {...input, catalogLink: catalogSelection ?? null}},
    }
    : {
      valid: true,
      write: {
        kind: 'update',
        input: {
          ...input,
          bookId: book.id,
          previouslyFinished: book.finished,
          pageCountClampFrom: pages.currentPage < book.currentPage
            ? book.currentPage
            : null,
          ...(effectiveCatalogSelection === undefined || sameCatalogLink
            ? {}
            : {catalogLink: effectiveCatalogSelection}),
        },
      },
    };
}

export function executeBookWrite(writer: BookWriter, write: PreparedBookWrite): Promise<void> {
  return write.kind === 'add'
    ? writer.addBook(write.input)
    : writer.updateBook(write.input);
}

export interface BookDraftValues {
  title: string;
  authorChips: AuthorChip[];
  pageCount: number | null | undefined;
  metadata: BookMetadata;
}

export function applyCatalogFill(
  current: BookDraftValues,
  result: CatalogSearchResult,
  authorList: readonly Author[],
): BookDraftValues & { truncatedAuthorsMessage: string | null } {
  const inheritingAuthors = current.authorChips.length === 0;
  return {
    title: fillMissingText(current.title, result.edition?.title || result.work.canonicalTitle),
    authorChips: fillMissingItems(
      current.authorChips,
      result.work.authors
        .slice(0, MAX_BOOK_AUTHORS)
        .map((author) => resolveChip(author.canonicalName, authorList)),
    ),
    truncatedAuthorsMessage: inheritingAuthors && result.work.authors.length > MAX_BOOK_AUTHORS
      ? `This work has ${result.work.authors.length} catalog authors. The first ${MAX_BOOK_AUTHORS} were copied to your personal book.`
      : null,
    pageCount: fillMissingPageCount(current.pageCount, [result.edition?.suggestedPageCount ?? undefined]),
    metadata: {
      coverUrl: fillMissingText(current.metadata.coverUrl, result.edition?.coverUrl || result.work.coverUrl),
      publisher: fillMissingText(current.metadata.publisher, result.edition?.publisher ?? ''),
      publishedDate: fillMissingText(current.metadata.publishedDate, result.edition?.publishedDate ?? ''),
      subjects: fillMissingItems(current.metadata.subjects, result.work.subjects),
      fiction: current.metadata.fiction ?? result.work.fiction,
      language: fillMissingText(
        current.metadata.language,
        effectiveLanguage(result.edition?.language ?? '', result.work.language),
      ),
    },
  };
}

export function applyIsbnFill(
  current: BookDraftValues,
  sources: IsbnSources,
  authorList: readonly Author[],
): BookDraftValues | null {
  const primary = sources.openLibrary ?? sources.google ?? sources.nb;
  if (primary === null) return null;
  return {
    title: fillMissingText(current.title, primary.title),
    authorChips: fillMissingItems(
      current.authorChips,
      primary.authorNames
        .slice(0, MAX_BOOK_AUTHORS)
        .map((name) => resolveChip(name, authorList)),
    ),
    pageCount: fillMissingPageCount(current.pageCount, [
      primary.pageCount,
      sources.google?.pageCount,
      sources.nb?.pageCount,
    ]),
    metadata: selectLookupMetadata(sources.openLibrary, sources.google, sources.nb),
  };
}
