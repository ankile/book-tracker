// Google Books volume parsing. Google supplies the preferred cover and
// fiction classification during interactive ISBN lookup. Open Library keeps
// precedence for detailed subjects and bibliographic fields.
//
// Its value over Open Library is the fiction/non-fiction axis: categories
// are BISAC top-level headings ("Business & Economics", "Science"), which
// classify a book even when Open Library's free-form subjects don't.
import { normalizeLanguageCode } from '../../../shared/language.ts';
import type { BookLookupResult } from '../interfaces/metadata.ts';
import {
  optionalPageCount,
  optionalRecord,
  optionalString,
  requireRecord,
  stringList,
} from './bookMetadata.ts';

// BISAC top-level headings that are non-fiction. A category outside this
// list and not matching the fiction test leaves the verdict unknown rather
// than guessing — Google occasionally emits odd values ("Texas").
const NONFICTION_CATEGORIES = new Set([
  'antiques & collectibles', 'architecture', 'art', 'bibles',
  'biography', 'biography & autobiography', 'body, mind & spirit',
  'business & economics', 'computers', 'cooking', 'crafts & hobbies',
  'design', 'education', 'family & relationships', 'games & activities',
  'gardening', 'health & fitness', 'history', 'house & home', 'humor',
  'language arts & disciplines', 'law', 'literary criticism',
  'mathematics', 'medical', 'music', 'nature', 'performing arts', 'pets',
  'philosophy', 'photography', 'political science', 'psychology',
  'reference', 'religion', 'science', 'self-help', 'social science',
  'sports & recreation', 'study aids', 'technology & engineering',
  'transportation', 'travel', 'true crime',
]);

export function parseGoogleVolume(value: unknown): BookLookupResult {
  const volume = requireRecord(value, 'Google Books volume');
  const categories = stringList(volume.categories).map((category) => category.trim()).filter((category) => category !== '');
  const imageLinks = optionalRecord(volume.imageLinks);
  return {
    title: optionalString(volume.title) ?? '',
    authorNames: stringList(volume.authors),
    pageCount: optionalPageCount(volume.pageCount),
    // Google serves some thumbnails over http; force https or the browser
    // blocks them as mixed content on the deployed site.
    coverUrl: (optionalString(imageLinks?.thumbnail) ?? '').replace(/^http:/, 'https:'),
    publisher: optionalString(volume.publisher) ?? '',
    publishedDate: optionalString(volume.publishedDate) ?? '',
    subjects: categories,
    fiction: deriveFictionFromCategories(categories),
    language: normalizeLanguageCode(optionalString(volume.language) ?? ''),
  };
}

// "Fiction", "Juvenile Fiction", "Fiction / Fantasy / Epic" -> true;
// a known non-fiction heading -> false; anything else -> null (unknown).
export function deriveFictionFromCategories(categories: readonly string[]): boolean | null {
  let sawNonfiction = false;
  for (const category of categories) {
    const lower = category.toLowerCase();
    if (/\bfiction\b/.test(lower) && !lower.includes('nonfiction') && !lower.includes('non-fiction')) {
      return true;
    }
    // Sub-headings arrive slash-joined; the top-level part is the verdict.
    if (NONFICTION_CATEGORIES.has(lower.split('/')[0].trim())) sawNonfiction = true;
  }
  return sawNonfiction ? false : null;
}
