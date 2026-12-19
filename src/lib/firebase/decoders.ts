import {decodeConnection, decodeTimerStartClock, decodeTimerV2} from '../../../shared/timeTracking.ts';
import type {Connection} from '../../../shared/timeTracking.ts';
import {
  DocumentReference,
  Timestamp,
  type DocumentData,
} from 'firebase/firestore';
import type {
  Author,
  AuthorKind,
  AuthorRetirement,
  LegacyEmbeddedAuthor,
} from '../interfaces/author.ts';
import type {
  Book,
  ActiveTimer,
  CurrentBook,
  LegacyEmbeddedAuthorsBook,
  LegacyStringAuthorBook,
} from '../interfaces/book.ts';
import type {
  CatalogLink,
  CatalogMatchMethod,
  CatalogSelection,
  EditionWordEstimate,
} from '../interfaces/catalog.ts';
import type { BookMetadata } from '../interfaces/metadata.ts';
import type { PlanEntry, PlannedAuthor, ReadingPlanSettings } from '../interfaces/readingPlan.ts';
import type { Profile, ProfileDiscovery, ProfileView } from '../interfaces/profile.ts';
import type { BookUpdate, ReadingSession } from '../interfaces/reading.ts';
import { isFinished } from '../utils/finished.ts';
import { orderedZones, type ReadingZone } from '../utils/readingZones.ts';

import {
  DataDecodeError,
  boolean,
  boundedString,
  exactKeys,
  fail,
  integer,
  isoTimestamp,
  nonEmptyString,
  number,
  profileDay,
  profileLink,
  profileRecords,
  profileStats,
  profileYear,
  record,
  string,
  type Data,
} from './profileDecoders.ts';

export { DataDecodeError, decodeProfileView } from './profileDecoders.ts';


export interface UserDocument {
  timeTracking?: Connection;
  uid: string;
  email: string;
  // Status-only (SEC-004): the credential lives server-side in the
  // secrets database and never reaches the client or its IndexedDB
  // mirror. Presence of this map means "connected".
  toggl?: {
    workspaceId: number;
    projectId: number;
    connectedAt: Timestamp;
  };
}

function timestamp(value: unknown, context: string): Timestamp {
  if (!(value instanceof Timestamp)) return fail(context, 'a Firestore Timestamp');
  return value;
}

function reference(value: unknown, context: string): DocumentReference<DocumentData> {
  if (!(value instanceof DocumentReference)) {
    return fail(context, 'a Firestore DocumentReference');
  }
  return value;
}

function strings(value: unknown, context: string): string[] {
  if (!Array.isArray(value)) return fail(context, 'an array');
  return value.map((entry, index) => string(entry, `${context}[${index}]`));
}

function nullableNonEmptyString(value: unknown, context: string): string | null {
  return value === undefined || value === null ? null : nonEmptyString(value, context);
}

function catalogMatchMethod(value: unknown, context: string): CatalogMatchMethod | null {
  if (value === undefined || value === null) return null;
  const decoded = string(value, context);
  if (
    decoded !== 'isbn' &&
    decoded !== 'external-id' &&
    decoded !== 'catalog-choice' &&
    decoded !== 'migration' &&
    decoded !== 'admin'
  ) {
    return fail(context, 'isbn, external-id, catalog-choice, migration, admin, or null');
  }
  return decoded;
}

function catalogLink(data: Data, context: string): CatalogLink {
  const link: CatalogLink = {
    workId: nullableNonEmptyString(data.workId, `${context}.workId`),
    editionId: nullableNonEmptyString(data.editionId, `${context}.editionId`),
    matchMethod: catalogMatchMethod(data.matchMethod, `${context}.matchMethod`),
    linkedAt: data.linkedAt === undefined || data.linkedAt === null
      ? null
      : timestamp(data.linkedAt, `${context}.linkedAt`),
  };
  if (link.workId === null) {
    if (link.editionId !== null || link.matchMethod !== null || link.linkedAt !== null) {
      return fail(context, 'editionId, matchMethod, and linkedAt to be null when workId is null');
    }
    return link;
  }
  if (link.matchMethod === null || link.linkedAt === null) {
    return fail(context, 'matchMethod and linkedAt for a linked work');
  }
  return link;
}


function metadata(data: Data, context: string): BookMetadata {
  const subjectsValue = data.subjects ?? [];
  const fictionValue = data.fiction ?? null;
  if (fictionValue !== null && typeof fictionValue !== 'boolean') {
    fail(`${context}.fiction`, 'boolean or null');
  }
  return {
    coverUrl: string(data.coverUrl ?? '', `${context}.coverUrl`),
    publisher: string(data.publisher ?? '', `${context}.publisher`),
    publishedDate: string(data.publishedDate ?? '', `${context}.publishedDate`),
    subjects: strings(subjectsValue, `${context}.subjects`),
    fiction: fictionValue,
    language: string(data.language ?? '', `${context}.language`),
  };
}

function activeTimer(value: unknown, context: string): ActiveTimer | null {
  if (value === undefined || value === null) return null;
  const data = record(value, context);
  if (data.version === 2) return decodeTimerV2(data);
  if (data.state === 'stopping') {
    exactKeys(data, ['state', 'entryId', 'start', 'queueId'], context);
    const entryId = integer(data.entryId, `${context}.entryId`);
    if (entryId <= 0) fail(`${context}.entryId`, 'a positive integer');
    return {
      state: 'stopping',
      entryId,
      start: isoTimestamp(data.start, `${context}.start`),
      queueId: boundedString(data.queueId, `${context}.queueId`, 600),
    };
  }
  if (data.state === 'starting' || data.state === 'outcome-unknown') {
    exactKeys(
      data,
      ['state', 'operationId', 'start', 'claimedAt', ...(data.state === 'outcome-unknown' ? ['error'] : [])],
      context,
    );
    const shared = {
      state: data.state,
      operationId: boundedString(data.operationId, `${context}.operationId`, 100),
      start: isoTimestamp(data.start, `${context}.start`),
      claimedAt: timestamp(data.claimedAt, `${context}.claimedAt`),
    };
    return data.state === 'starting'
      ? shared
      : { ...shared, error: boundedString(data.error, `${context}.error`, 1000) };
  }
  if (data.state !== undefined) fail(`${context}.state`, 'starting, stopping, outcome-unknown, or absent');
  exactKeys(data, ['entryId', 'operationId', 'start'], context);
  const start = isoTimestamp(data.start, `${context}.start`);
  if (data.entryId === undefined) return data.operationId === undefined
    ? { start }
    : { start, operationId: boundedString(data.operationId, `${context}.operationId`, 100) };
  const entryId = integer(data.entryId, `${context}.entryId`);
  if (entryId <= 0) fail(`${context}.entryId`, 'a positive integer');
  return { start, entryId };
}

function embeddedAuthors(value: unknown, context: string): LegacyEmbeddedAuthor[] {
  if (!Array.isArray(value)) return fail(context, 'an array');
  return value.map((entry, index) => {
    const author = record(entry, `${context}[${index}]`);
    return {
      id: nonEmptyString(author.id, `${context}[${index}].id`),
      name: nonEmptyString(author.name, `${context}[${index}].name`),
    };
  });
}

export function decodeBook(id: string, value: unknown, path: string): Book {
  const data = record(value, path);
  const timer = activeTimer(data.activeTimer, `${path}.activeTimer`);
  const currentPage = number(data.currentPage, `${path}.currentPage`);
  const pageCount = number(data.pageCount, `${path}.pageCount`);
  const shared = {
    id,
    currentPage,
    currentPageUpdateId: data.currentPageUpdateId === undefined || data.currentPageUpdateId === null
      ? null
      : nonEmptyString(data.currentPageUpdateId, `${path}.currentPageUpdateId`),
    pageCount,
    pagesRead: number(data.pagesRead ?? 0, `${path}.pagesRead`),
    timeRead: number(data.timeRead ?? 0, `${path}.timeRead`),
    title: nonEmptyString(data.title, `${path}.title`),
    finished: data.finished === undefined
      ? isFinished(currentPage, pageCount)
      : boolean(data.finished, `${path}.finished`),
    // Absent on documents written before the field existed; null is the
    // stored value for an unfinished book.
    finishedAt: data.finishedAt === undefined || data.finishedAt === null
      ? null
      : timestamp(data.finishedAt, `${path}.finishedAt`),
    // Absent on documents written before the field existed; null is the
    // stored value for a book never read.
    lastReadAt: data.lastReadAt === undefined || data.lastReadAt === null
      ? null
      : timestamp(data.lastReadAt, `${path}.lastReadAt`),
    isbn: string(data.isbn ?? '', `${path}.isbn`),
    owner: reference(data.owner, `${path}.owner`),
    createdAt: timestamp(data.createdAt, `${path}.createdAt`),
    updatedAt: timestamp(data.updatedAt, `${path}.updatedAt`),
    activeTimer: timer,
    activeTimerClock: decodeTimerStartClock(
      data.activeTimerClock,
      timer !== null && 'version' in timer && timer.version === 2 ? timer : null,
    ),
    ...catalogLink(data, path),
    ...metadata(data, path),
  };

  const authorIds = data.authorIds === undefined
    ? undefined
    : strings(data.authorIds, `${path}.authorIds`);
  const legacyAuthor = data.author === undefined
    ? undefined
    : string(data.author, `${path}.author`);
  const legacyAuthors = data.authors === undefined
    ? undefined
    : embeddedAuthors(data.authors, `${path}.authors`);

  if (legacyAuthor !== undefined) {
    const book: LegacyStringAuthorBook = {
      ...shared,
      author: legacyAuthor,
      ...(authorIds === undefined ? {} : { authorIds }),
    };
    if (legacyAuthors !== undefined) book.authors = legacyAuthors;
    return book;
  }
  if (legacyAuthors !== undefined) {
    const book: LegacyEmbeddedAuthorsBook = {
      ...shared,
      authors: legacyAuthors,
      ...(authorIds === undefined ? {} : { authorIds }),
    };
    return book;
  }
  if (authorIds === undefined) fail(path, 'authorIds or a documented legacy author field');
  const book: CurrentBook = { ...shared, authorIds };
  return book;
}

// An edition's Word Counter estimate, or null when it has none. Only the
// fields the statistics use are read: the server owns the full record
// (functions/src/decoders.ts) and may grow it.
export function decodeEditionWordEstimate(value: unknown, path: string): EditionWordEstimate | null {
  const data = record(value, path);
  if (data.wordEstimate === undefined) return null;
  const context = `${path}.wordEstimate`;
  const estimate = record(data.wordEstimate, context);
  const pageCountBasis = integer(estimate.pageCountBasis, `${context}.pageCountBasis`);
  const wordsPerPage = number(estimate.wordsPerPage, `${context}.wordsPerPage`);
  const wordsPerPageLow = number(estimate.wordsPerPageLow, `${context}.wordsPerPageLow`);
  const wordsPerPageHigh = number(estimate.wordsPerPageHigh, `${context}.wordsPerPageHigh`);
  if (pageCountBasis <= 0 || wordsPerPageLow < 0 || wordsPerPageLow > wordsPerPage ||
      wordsPerPage <= 0 || wordsPerPageHigh < wordsPerPage) {
    return fail(context, 'a positive page count and 0 ≤ low ≤ words per page ≤ high');
  }
  return { pageCountBasis, wordsPerPage, wordsPerPageLow, wordsPerPageHigh };
}

export function decodeCatalogAuthor(id: string, value: unknown, path: string): Author {
  const data = record(value, path);
  const name = nonEmptyString(data.canonicalName, `${path}.canonicalName`);
  const alternateNames = strings(data.alternateNames, `${path}.alternateNames`);
  const sortName = nonEmptyString(data.sortName, `${path}.sortName`);
  strings(data.nameKeys, `${path}.nameKeys`);
  strings(data.mergedFrom, `${path}.mergedFrom`);
  const kindValue = string(data.kind, `${path}.kind`);
  if (kindValue !== 'person' && kindValue !== 'entity' && kindValue !== 'placeholder') {
    fail(`${path}.kind`, 'person, entity, or placeholder');
  }
  const status = string(data.status, `${path}.status`);
  let retirement: AuthorRetirement | undefined;
  if (status === 'merged') {
    retirement = {
      reason: 'merged',
      targetId: nonEmptyString(data.mergedInto, `${path}.mergedInto`),
    };
  } else if (status !== 'active') {
    fail(`${path}.status`, 'active or merged');
  }
  return {
    id,
    name,
    nameLower: name.toLowerCase(),
    alternateNames,
    sortName,
    kind: kindValue,
    ...(retirement === undefined ? {} : {retirement}),
  };
}








export function decodeProfile(username: string, value: unknown, path: string): Profile {
  const data = record(value, path);
  exactKeys(
    data,
    ['uid', 'public', 'givenName', 'familyName', 'links', 'stats', 'records', 'years', 'days', 'updatedAt'],
    path,
  );
  if (!Array.isArray(data.links)) fail(`${path}.links`, 'an array');
  if (!Array.isArray(data.years)) fail(`${path}.years`, 'an array');
  if (!Array.isArray(data.days)) fail(`${path}.days`, 'an array');
  return {
    username,
    uid: nonEmptyString(data.uid, `${path}.uid`),
    public: boolean(data.public, `${path}.public`),
    givenName: string(data.givenName, `${path}.givenName`),
    familyName: string(data.familyName, `${path}.familyName`),
    links: data.links.map((entry, index) => profileLink(entry, `${path}.links[${index}]`)),
    stats: profileStats(data.stats, `${path}.stats`),
    records: profileRecords(data.records, `${path}.records`),
    years: data.years.map((entry, index) => profileYear(entry, `${path}.years[${index}]`)),
    days: data.days.map((entry, index) => profileDay(entry, `${path}.days[${index}]`)),
    updatedAt: timestamp(data.updatedAt, `${path}.updatedAt`),
  };
}


export function profileView(profile: Profile): ProfileView {
  return {
    username: profile.username,
    public: profile.public,
    givenName: profile.givenName,
    familyName: profile.familyName,
    links: profile.links,
    stats: profile.stats,
    records: profile.records,
    years: profile.years,
    days: profile.days,
    updatedAt: profile.updatedAt.toDate().toISOString(),
  };
}

export function decodeProfileDiscovery(value: unknown, path: string): ProfileDiscovery {
  const data = record(value, path);
  exactKeys(data, ['uid', 'createdAt'], path);
  return {
    uid: nonEmptyString(data.uid, `${path}.uid`),
    createdAt: timestamp(data.createdAt, `${path}.createdAt`),
  };
}

export function decodeUser(value: unknown, path: string): UserDocument {
  const data = record(value, path);
  const togglValue = data.toggl;
  if (togglValue === undefined) {
    return {
      ...(data.timeTracking === undefined ? {} : {timeTracking:decodeConnection(data.timeTracking)}),
    uid: nonEmptyString(data.uid, `${path}.uid`),
      email: nonEmptyString(data.email, `${path}.email`),
    };
  }
  const toggl = record(togglValue, `${path}.toggl`);
  return {
    ...(data.timeTracking === undefined ? {} : {timeTracking:decodeConnection(data.timeTracking)}),
    uid: nonEmptyString(data.uid, `${path}.uid`),
    email: nonEmptyString(data.email, `${path}.email`),
    toggl: {
      workspaceId: integer(toggl.workspaceId, `${path}.toggl.workspaceId`),
      projectId: integer(toggl.projectId, `${path}.toggl.projectId`),
      connectedAt: timestamp(toggl.connectedAt, `${path}.toggl.connectedAt`),
    },
  };
}

export function decodeBookUpdate(id: string, value: unknown, path: string): BookUpdate {
  const data = record(value, path);
  const type = string(data.type, `${path}.type`);
  const createdAt = timestamp(data.createdAt, `${path}.createdAt`);
  const shared = {
    id,
    owner: reference(data.owner, `${path}.owner`),
    book: reference(data.book, `${path}.book`),
    fromPage: number(data.fromPage, `${path}.fromPage`),
    toPage: number(data.toPage, `${path}.toPage`),
    pagesRead: number(data.pagesRead, `${path}.pagesRead`),
    createdAt,
    updatedAt: data.updatedAt === undefined
      ? createdAt
      : timestamp(data.updatedAt, `${path}.updatedAt`),
  };
  if (shared.pagesRead !== shared.toPage - shared.fromPage) {
    fail(`${path}.pagesRead`, 'toPage - fromPage');
  }
  if (type === 'reading') {
    return { ...shared, type, timeRead: number(data.timeRead, `${path}.timeRead`) };
  }
  if (type === 'update') return { ...shared, type };
  return fail(`${path}.type`, 'reading or update');
}

export function decodeReadingSession(id: string, value: unknown, path: string): ReadingSession {
  const decoded = decodeBookUpdate(id, value, path);
  if (decoded.type !== 'reading') fail(path, 'a reading session');
  return decoded;
}

function nullablePositiveNumber(value: unknown, context: string): number | null {
  if (value === undefined || value === null) return null;
  const decoded = number(value, context);
  if (decoded <= 0) return fail(context, 'a positive number');
  return decoded;
}

// A planned entry's shared-work choice is stored flat like a book's link
// but without linkedAt: the book stamps that when Start reading creates it.
function plannedCatalogLink(data: Data, context: string): CatalogSelection | null {
  const workId = nullableNonEmptyString(data.workId, `${context}.workId`);
  const editionId = nullableNonEmptyString(data.editionId, `${context}.editionId`);
  const matchMethod = catalogMatchMethod(data.matchMethod, `${context}.matchMethod`);
  if (workId === null) {
    if (editionId !== null || matchMethod !== null) {
      return fail(context, 'editionId and matchMethod to be null when workId is null');
    }
    return null;
  }
  if (matchMethod !== 'isbn' && matchMethod !== 'external-id' && matchMethod !== 'catalog-choice') {
    return fail(`${context}.matchMethod`, 'isbn, external-id, or catalog-choice');
  }
  return { workId, editionId, matchMethod };
}

function plannedAuthors(value: unknown, context: string): PlannedAuthor[] {
  if (!Array.isArray(value)) return fail(context, 'an array');
  return value.map((entry, index) => {
    const author = record(entry, `${context}[${index}]`);
    exactKeys(author, ['id', 'name'], `${context}[${index}]`);
    return {
      id: nullableNonEmptyString(author.id, `${context}[${index}].id`),
      name: nonEmptyString(author.name, `${context}[${index}].name`),
    };
  });
}

export function decodePlanEntry(id: string, value: unknown, path: string): PlanEntry {
  const data = record(value, path);
  const kind = string(data.kind, `${path}.kind`);
  const base = {
    id,
    rank: number(data.rank, `${path}.rank`),
    manualMinutesPerPage: nullablePositiveNumber(data.manualMinutesPerPage, `${path}.manualMinutesPerPage`),
    createdAt: timestamp(data.createdAt, `${path}.createdAt`),
    updatedAt: timestamp(data.updatedAt, `${path}.updatedAt`),
  };
  if (kind === 'book') {
    exactKeys(data, ['kind', 'rank', 'manualMinutesPerPage', 'createdAt', 'updatedAt'], path);
    return { ...base, kind };
  }
  if (kind !== 'planned') return fail(`${path}.kind`, 'planned or book');
  const pageCount = data.pageCount === undefined || data.pageCount === null
    ? null
    : integer(data.pageCount, `${path}.pageCount`);
  if (pageCount !== null && pageCount <= 0) fail(`${path}.pageCount`, 'a positive integer');
  return {
    ...base,
    kind,
    title: nonEmptyString(data.title, `${path}.title`),
    authors: plannedAuthors(data.authors, `${path}.authors`),
    pageCount,
    isbn: string(data.isbn, `${path}.isbn`),
    catalogLink: plannedCatalogLink(data, path),
    ...metadata(data, path),
  };
}

// The reader's time zones (utils/readingZones.ts), in the order they took
// effect. The rules let the owner only append, so the list can hold an
// entry that began before the one above it (a device that was offline).
export function decodeReadingZones(value: unknown, path: string): ReadingZone[] {
  const data = record(value, path);
  exactKeys(data, ['zones'], path);
  if (!Array.isArray(data.zones) || data.zones.length === 0) return fail(`${path}.zones`, 'a non-empty list');
  return orderedZones(data.zones.map((entry: unknown, index: number) => {
    const at = `${path}.zones[${index}]`;
    const zone = record(entry, at);
    exactKeys(zone, ['since', 'timeZone'], at);
    const timeZone = nonEmptyString(zone.timeZone, `${at}.timeZone`);
    // A name this device's Intl does not know throws here, at the decode,
    // and not later in the middle of a statistic.
    new Intl.DateTimeFormat('en-US', { timeZone });
    return { since: timestamp(zone.since, `${at}.since`).toMillis(), timeZone };
  }));
}

export function decodeReadingPlanSettings(value: unknown, path: string): ReadingPlanSettings {
  const data = record(value, path);
  exactKeys(data, ['dailyMinutesOverride', 'updatedAt'], path);
  return {
    dailyMinutesOverride: nullablePositiveNumber(data.dailyMinutesOverride, `${path}.dailyMinutesOverride`),
    updatedAt: timestamp(data.updatedAt, `${path}.updatedAt`),
  };
}

