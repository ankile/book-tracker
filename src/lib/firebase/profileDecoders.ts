import {
  PROFILE_LINK_TYPES,
  type Momentum,
  type ProfileDay,
  type ProfileLink,
  type ProfileRecords,
  type ProfileStats,
  type ProfileView,
  type ProfileYear,
  type PublishedSuperlatives,
} from '../interfaces/profile.ts';

// Decoders with no Firestore runtime dependency: the primitives the
// Firestore document decoders share, and the public profile projection.
// Kept apart from decoders.ts (which imports Timestamp and
// DocumentReference) so the anonymous /profiles/<username> page can decode
// its JSON without loading the Firestore SDK.
export type Data = Record<string, unknown>;

export class DataDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataDecodeError';
  }
}

export function fail(context: string, expected: string): never {
  throw new DataDecodeError(`${context}: expected ${expected}`);
}

export function record(value: unknown, context: string): Data {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(context, 'an object');
  }
  return value as Data;
}

export function string(value: unknown, context: string): string {
  if (typeof value !== 'string') return fail(context, 'a string');
  return value;
}

export function nonEmptyString(value: unknown, context: string): string {
  const decoded = string(value, context);
  if (decoded.length === 0) return fail(context, 'a non-empty string');
  return decoded;
}

export function boundedString(value: unknown, context: string, maxLength: number): string {
  const decoded = nonEmptyString(value, context);
  if (decoded.length > maxLength) return fail(context, `at most ${maxLength} characters`);
  return decoded;
}

export const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function calendarValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  if (match === null || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  return calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day &&
    calendar.getUTCHours() === hour &&
    calendar.getUTCMinutes() === minute &&
    calendar.getUTCSeconds() === second;
}

export function isoTimestamp(value: unknown, context: string): string {
  const decoded = boundedString(value, context, 64);
  if (!calendarValidIsoTimestamp(decoded)) return fail(context, 'an ISO timestamp');
  return decoded;
}

export function number(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fail(context, 'a finite number');
  }
  return value;
}

export function integer(value: unknown, context: string): number {
  const decoded = number(value, context);
  if (!Number.isInteger(decoded)) return fail(context, 'an integer');
  return decoded;
}

export function boolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') return fail(context, 'a boolean');
  return value;
}

export function exactKeys(value: Data, allowed: readonly string[], context: string): void {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length > 0) fail(context, `only keys ${allowed.join(', ')}`);
}

export function profileLink(value: unknown, context: string): ProfileLink {
  const data = record(value, context);
  exactKeys(data, ['type', 'value', 'label'], context);
  const type = string(data.type, `${context}.type`);
  const supportedType = PROFILE_LINK_TYPES.find((candidate) => candidate === type);
  if (supportedType === undefined) fail(`${context}.type`, 'a supported profile link type');
  const label = data.label === undefined ? undefined : string(data.label, `${context}.label`);
  return {
    type: supportedType,
    value: string(data.value, `${context}.value`),
    ...(label === undefined ? {} : { label }),
  };
}

export function profileStats(value: unknown, context: string): ProfileStats {
  const data = record(value, context);
  const keys = [
    'totalBooks', 'finishedBooks', 'readingBooks', 'totalTimeReadHours',
    'totalPagesRead', 'booksPerYear', 'avgTimePerBook', 'authors',
  ] as const;
  exactKeys(data, keys, context);
  return {
    totalBooks: number(data.totalBooks, `${context}.totalBooks`),
    finishedBooks: number(data.finishedBooks, `${context}.finishedBooks`),
    readingBooks: number(data.readingBooks, `${context}.readingBooks`),
    totalTimeReadHours: number(data.totalTimeReadHours, `${context}.totalTimeReadHours`),
    totalPagesRead: number(data.totalPagesRead, `${context}.totalPagesRead`),
    booksPerYear: number(data.booksPerYear, `${context}.booksPerYear`),
    avgTimePerBook: number(data.avgTimePerBook, `${context}.avgTimePerBook`),
    authors: number(data.authors, `${context}.authors`),
  };
}

export function profileYear(value: unknown, context: string): ProfileYear {
  const data = record(value, context);
  exactKeys(data, ['year', 'count', 'hours', 'pages'], context);
  return {
    year: integer(data.year, `${context}.year`),
    count: number(data.count, `${context}.count`),
    hours: number(data.hours, `${context}.hours`),
    pages: number(data.pages, `${context}.pages`),
  };
}

export function profileDay(value: unknown, context: string): ProfileDay {
  const data = record(value, context);
  exactKeys(data, ['day', 'pagesRead', 'timeRead', 'sessions'], context);
  return {
    day: string(data.day, `${context}.day`),
    pagesRead: number(data.pagesRead, `${context}.pagesRead`),
    timeRead: number(data.timeRead, `${context}.timeRead`),
    sessions: number(data.sessions, `${context}.sessions`),
  };
}

export function momentum(value: unknown, context: string): Momentum | null {
  if (value === null) return null;
  const data = record(value, context);
  exactKeys(data, ['recentPagesPerDay', 'lifetimePagesPerDay', 'ratio'], context);
  return {
    recentPagesPerDay: number(data.recentPagesPerDay, `${context}.recentPagesPerDay`),
    lifetimePagesPerDay: number(data.lifetimePagesPerDay, `${context}.lifetimePagesPerDay`),
    ratio: data.ratio === null ? null : number(data.ratio, `${context}.ratio`),
  };
}

export function superlatives(value: unknown, context: string): PublishedSuperlatives {
  const data = record(value, context);
  exactKeys(data, ['biggestDay', 'longestSession', 'medianSessionMinutes', 'fastestFinish'], context);

  const biggestDay = data.biggestDay === null
    ? null
    : (() => {
        const row = record(data.biggestDay, `${context}.biggestDay`);
        exactKeys(row, ['day', 'pages'], `${context}.biggestDay`);
        return {
          day: string(row.day, `${context}.biggestDay.day`),
          pages: number(row.pages, `${context}.biggestDay.pages`),
        };
      })();
  const longestSession = data.longestSession === null
    ? null
    : (() => {
        const row = record(data.longestSession, `${context}.longestSession`);
        exactKeys(row, ['minutes'], `${context}.longestSession`);
        return { minutes: number(row.minutes, `${context}.longestSession.minutes`) };
      })();
  const fastestFinish = data.fastestFinish === null
    ? null
    : (() => {
        const row = record(data.fastestFinish, `${context}.fastestFinish`);
        exactKeys(row, ['days', 'pageCount'], `${context}.fastestFinish`);
        return {
          days: number(row.days, `${context}.fastestFinish.days`),
          pageCount: number(row.pageCount, `${context}.fastestFinish.pageCount`),
        };
      })();
  return {
    biggestDay,
    longestSession,
    medianSessionMinutes: number(data.medianSessionMinutes, `${context}.medianSessionMinutes`),
    fastestFinish,
  };
}

export function profileRecords(value: unknown, context: string): ProfileRecords | null {
  if (value === null) return null;
  const data = record(value, context);
  exactKeys(data, ['momentum', 'superlatives'], context);
  return {
    momentum: momentum(data.momentum, `${context}.momentum`),
    superlatives: superlatives(data.superlatives, `${context}.superlatives`),
  };
}

// The /profiles/<username>.json projection served by the publicweb
// function. Same field decoders as the Firestore document, but no uid (the
// endpoint never sends one) and an ISO updatedAt.
export function decodeProfileView(value: unknown, path: string): ProfileView {
  const data = record(value, path);
  exactKeys(
    data,
    ['username', 'givenName', 'familyName', 'links', 'stats', 'records', 'years', 'days', 'updatedAt'],
    path,
  );
  if (!Array.isArray(data.links)) fail(`${path}.links`, 'an array');
  if (!Array.isArray(data.years)) fail(`${path}.years`, 'an array');
  if (!Array.isArray(data.days)) fail(`${path}.days`, 'an array');
  return {
    username: nonEmptyString(data.username, `${path}.username`),
    public: true,
    givenName: string(data.givenName, `${path}.givenName`),
    familyName: string(data.familyName, `${path}.familyName`),
    links: data.links.map((entry, index) => profileLink(entry, `${path}.links[${index}]`)),
    stats: profileStats(data.stats, `${path}.stats`),
    records: profileRecords(data.records, `${path}.records`),
    years: data.years.map((entry, index) => profileYear(entry, `${path}.years[${index}]`)),
    days: data.days.map((entry, index) => profileDay(entry, `${path}.days[${index}]`)),
    updatedAt: isoTimestamp(data.updatedAt, `${path}.updatedAt`),
  };
}
