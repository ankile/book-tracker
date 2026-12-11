import type { BookLookupResult } from '../interfaces/metadata.ts';
import { parseOpenLibraryBook } from './bookMetadata.ts';
import { parseGoogleVolume } from './googleBooks.ts';
import {
  extractModsCoverUrl,
  extractModsGenres,
  extractModsLanguage,
  nbModsUrl,
  nbSearchUrl,
  parseNbItem,
} from './nasjonalbiblioteket.ts';

// The three ISBN sources the add-book form and the catalog console ask,
// each answering what it knows or null: Open Library (open, from the
// browser), the national library (open, from the browser; its genres,
// language and any public cover live in a second MODS request), and
// Google Books (through a callable that holds the metered key, passed in
// so this module owns no Firebase). The sources' field precedence is
// selectLookupMetadata's business.
//
// No source is load-bearing: one that is down, rate-limited, answering
// garbage or not answering at all is logged and counts as knowing nothing,
// so the lookup still returns what the others found. Open Library's data
// API went dark on 2026-09-18 (an empty 404 for every ISBN) and, as the
// first source asked, took the whole Look up button with it; a source that
// hangs instead of failing held the button for the browser's own ~60 s.
export interface IsbnSources {
  openLibrary: BookLookupResult | null;
  google: BookLookupResult | null;
  nb: BookLookupResult | null;
}

export interface IsbnLookupDeps {
  google: (isbn13: string) => Promise<{ volume: unknown }>;
  fetch?: typeof fetch;
}

type Data = Record<string, unknown>;

function requireRecord(value: unknown, context: string): Data {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object.`);
  }
  return value as Data;
}

function optionalRecord(value: unknown): Data | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Data) : undefined;
}

// The per-source fetchers throw on anything unexpected; lookupIsbnSources
// is where a throw becomes "this source knows nothing".
export async function fetchOpenLibrary(
  isbn13: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<BookLookupResult | null> {
  const response = await fetchImpl(
    `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn13}&format=json&jscmd=data`,
    { signal },
  );
  if (!response.ok) throw new Error(`Open Library ${response.status}`);
  const data = requireRecord(await response.json(), 'Open Library response');
  const record = data[`ISBN:${isbn13}`];
  return record === undefined ? null : parseOpenLibraryBook(record);
}

export async function fetchNasjonalbiblioteket(
  isbn13: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<BookLookupResult | null> {
  const response = await fetchImpl(nbSearchUrl(isbn13), { signal });
  if (!response.ok) throw new Error(`Nasjonalbiblioteket ${response.status}`);
  const body = requireRecord(await response.json(), 'Nasjonalbiblioteket response');
  const embedded = optionalRecord(body._embedded);
  const items = embedded?.items;
  const item = Array.isArray(items) ? items[0] : undefined;
  if (item === undefined) return null;
  const itemData = requireRecord(item, 'Nasjonalbiblioteket item');
  if (typeof itemData.id !== 'string') throw new Error('Nasjonalbiblioteket item id must be a string.');
  const mods = await fetchImpl(nbModsUrl(itemData.id), { signal });
  if (!mods.ok) throw new Error(`Nasjonalbiblioteket MODS ${mods.status}`);
  const modsXml = await mods.text();
  const parsed = parseNbItem(
    item,
    extractModsGenres(modsXml),
    extractModsCoverUrl(modsXml),
    extractModsLanguage(modsXml),
  );
  return {
    title: parsed.title,
    authorNames: parsed.authorNames,
    pageCount: parsed.pageCount,
    coverUrl: parsed.coverUrl,
    publisher: parsed.publisher,
    publishedDate: parsed.publishedDate,
    subjects: parsed.subjects,
    fiction: parsed.fiction,
    language: parsed.language,
  };
}

export async function fetchGoogleBooks(isbn13: string, google: IsbnLookupDeps['google']): Promise<BookLookupResult | null> {
  const { volume } = await google(isbn13);
  return volume === null ? null : parseGoogleVolume(volume);
}

// How long each source may take before it counts as knowing nothing. The
// browser sources answer in well under a second when they are up. Google
// goes through a callable that may be cold-starting and that bounds its own
// upstream work at 8 s (functions/src/booksapi.ts), so it gets longer.
export const BROWSER_SOURCE_TIMEOUT_MS = 5_000;
export const GOOGLE_SOURCE_TIMEOUT_MS = 10_000;

// The one place a source's failure is swallowed: logged for the console,
// null for the caller. Every source goes through here, so a dead source
// costs its own fields and nothing else. A source that has not answered by
// its deadline is a failed one: its requests are aborted, and the race
// returns even if the work underneath ignores the signal (the Google
// callable takes none).
async function answerOrNothing(
  source: string,
  timeoutMs: number,
  lookup: (signal: AbortSignal) => Promise<BookLookupResult | null>,
): Promise<BookLookupResult | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeout = new Error(`${source} did not answer within ${timeoutMs} ms`);
      controller.abort(timeout);
      reject(timeout);
    }, timeoutMs);
  });
  try {
    return await Promise.race([lookup(controller.signal), deadline]);
  } catch (error) {
    console.error(`${source} lookup failed`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The sources are independent, so they are asked at once: the answer waits
// for the slowest one, and no longer than its deadline.
export async function lookupIsbnSources(isbn13: string, deps: IsbnLookupDeps): Promise<IsbnSources> {
  const fetchImpl = deps.fetch ?? fetch;
  const [openLibrary, google, nb] = await Promise.all([
    answerOrNothing('Open Library', BROWSER_SOURCE_TIMEOUT_MS,
      (signal) => fetchOpenLibrary(isbn13, fetchImpl, signal)),
    answerOrNothing('Google Books', GOOGLE_SOURCE_TIMEOUT_MS, () => fetchGoogleBooks(isbn13, deps.google)),
    answerOrNothing('Nasjonalbiblioteket', BROWSER_SOURCE_TIMEOUT_MS,
      (signal) => fetchNasjonalbiblioteket(isbn13, fetchImpl, signal)),
  ]);
  return { openLibrary, google, nb };
}

// The source the title, authors and first page count come from: Open
// Library when it answered, else Google, else the national library.
export function primaryLookup(sources: IsbnSources): BookLookupResult | null {
  return sources.openLibrary ?? sources.google ?? sources.nb;
}
