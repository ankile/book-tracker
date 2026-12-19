import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';
import { app } from './index.ts';
import type {
  CatalogAddEditionRequest,
  CatalogAddEditionResponse,
  CatalogCreateRequest,
  CatalogCreateResponse,
  CatalogSearchRequest,
  CatalogSearchResponse,
  EnsureCatalogAuthorsRequest,
  EnsureCatalogAuthorsResponse,
  WorkReadersRequest,
  WorkReadersResponse,
} from '../interfaces/catalog.ts';
import {
  decodeCatalogAddEditionResponse,
  decodeCatalogCreateResponse,
  decodeCatalogSearchResponse,
  decodeEnsureCatalogAuthorsResponse,
  decodeWorkReadersResponse,
} from '../utils/catalogClient.ts';
import type { IssueReport } from '../utils/issueReport.ts';
import { emulatorPorts } from './emulatorPorts.ts';

export interface TogglConfigResponse {
  workspaceId: number;
  projectId: number;
}

export interface GoogleVolumeInfo {
  title?: string;
  authors?: string[];
  pageCount?: number;
  publisher?: string;
  publishedDate?: string;
  categories?: string[];
  imageLinks?: { thumbnail?: string };
}

export interface AdminUserRow {
  uid: string;
  email: string | null;
  emailVerified: boolean | null;
  signedUpAt: number | null;
  lastSignInAt: number | null;
  lastActiveAt: number | null;
  anomaly: string | null;
  books: number;
  pagesRead: number;
  timeRead: number;
  finishedBooks: number;
  readingSessions: number;
  lastReadAt: number | null;
  lastEditAt: number | null;
}

export interface AdminIssueRow {
  id: string;
  at: number;
  level: 'warn' | 'error';
  event: string;
  code: string | null;
  message: string;
  uid: string | null;
  email: string;
  emailVerified: boolean;
  malformed: boolean;
}

export interface AdminOverview {
  users: AdminUserRow[];
  issues: AdminIssueRow[];
  issueWindowDays: number;
  // Feed caps, enforced per account at query time; cappedAccounts is how
  // many accounts had more rows in the window than perAccount.
  issueCaps: {
    perAccount: number;
    cappedAccounts: number;
    // The capped accounts by email ("(deleted user)" when no auth record).
    cappedAccountEmails: string[];
    anonymous: number;
    anonymousCapped: boolean;
    // Rows shown of the rows that passed the per-account caps.
    shown: number;
    total: number;
    // Accounts (plus the anonymous group) with rows in the window, and how
    // many of them the 200-row cut left with at least one row shown.
    groupsWithRows: number;
    groupsShown: number;
    // Accounts whose read failed; their rows are missing from this feed.
    unreadAccounts: number;
    // Whether the read for rows without a uid failed.
    anonymousUnread: boolean;
  };
}

export const fns = getFunctions(app, 'europe-west1');

if (import.meta.env.DEV && import.meta.env.VITE_EMULATOR) {
  connectFunctionsEmulator(fns, '127.0.0.1', emulatorPorts(import.meta.env).functions);
}

// The SDK's default deadline is 70 s, long enough for a bad link to hold a
// disabled timer button or a "Loading…" page for over a minute. Callables
// the UI awaits on a tap, whose repeat is safe, get a bounded deadline: a
// warm call answers in about a second and a cold one in about three, so ten
// seconds only cuts off requests that were not coming back. accept is safe to
// time out because the saved outbox row replays the same operation ID, and
// acknowledge because acknowledging a resolved row again changes nothing.
// Writes whose repeat is not idempotent (catalog creates, connection
// changes, and the settings recovery actions other than acknowledge) keep
// the SDK default: a client-side deadline would report a failure for a write
// that may still land.
export const INTERACTIVE_TIMEOUT_MS = 10_000;
// The background sweep needs no answer, but recovery holds its run guard
// while it waits, which would skip foreground and reconnect passes.
export const SWEEP_TIMEOUT_MS = 20_000;
const interactive = { timeout: INTERACTIVE_TIMEOUT_MS };

export const togglSaveToken = httpsCallable<{ token: string }, TogglConfigResponse>(fns, 'toggl-savetoken');
export const togglClearToken = httpsCallable<Record<string, never>, { cleared: true }>(fns, 'toggl-cleartoken');
export const adminOverview = httpsCallable<Record<string, never>, AdminOverview>(fns, 'admin-overview');
export const lookupIsbn = httpsCallable<{ isbn: string }, { volume: GoogleVolumeInfo | null }>(fns, 'booksapi-lookupisbn', interactive);
export const registerLiveActivityDevice = httpsCallable<{ deviceId: string }, { secret: string }>(fns, 'liveactivity-registerdevice');
export const reportIssue = httpsCallable<IssueReport, { recorded: true }>(fns, 'telemetry-reportissue');

// The iPhone shell's Apple credential, checked server-side: linkTo names
// the signed-in account to connect it to, and its absence asks for a
// sign-in token (functions/src/appleNative.ts).
export interface AppleNativeRequest {
  idToken: string;
  rawNonce: string;
  linkTo?: string;
}
export type AppleNativeResponse = { linked: true } | { customToken: string };
export const appleNative = httpsCallable<AppleNativeRequest, AppleNativeResponse>(fns, 'auth-applenative');

const catalogSearchCallable = httpsCallable<CatalogSearchRequest, unknown>(fns, 'catalog-search', interactive);
const ensureCatalogAuthorsCallable = httpsCallable<EnsureCatalogAuthorsRequest, unknown>(fns, 'catalog-ensureauthors');
const workReadersCallable = httpsCallable<WorkReadersRequest, unknown>(fns, 'catalog-workreaders', interactive);
const catalogCreateCallable = httpsCallable<CatalogCreateRequest, unknown>(fns, 'catalog-create');
const catalogAddEditionCallable = httpsCallable<CatalogAddEditionRequest, unknown>(fns, 'catalog-addedition');

export async function catalogSearch(request: CatalogSearchRequest): Promise<CatalogSearchResponse> {
  return decodeCatalogSearchResponse((await catalogSearchCallable(request)).data);
}

export async function ensureCatalogAuthors(
  request: EnsureCatalogAuthorsRequest,
): Promise<EnsureCatalogAuthorsResponse> {
  return decodeEnsureCatalogAuthorsResponse(
    (await ensureCatalogAuthorsCallable(request)).data,
    request.authors.length,
  );
}

export async function catalogCreate(request: CatalogCreateRequest): Promise<CatalogCreateResponse> {
  return decodeCatalogCreateResponse((await catalogCreateCallable(request)).data);
}

export async function catalogAddEdition(
  request: CatalogAddEditionRequest,
): Promise<CatalogAddEditionResponse> {
  return decodeCatalogAddEditionResponse((await catalogAddEditionCallable(request)).data);
}

export async function workReaders(request: WorkReadersRequest): Promise<WorkReadersResponse> {
  return decodeWorkReadersResponse((await workReadersCallable(request)).data);
}

export const timerInspect = httpsCallable<{token: string}, unknown>(fns, 'timetracking-inspect', interactive);
export const timerConnect = httpsCallable<unknown, unknown>(fns, 'timetracking-connect');
export const timerContext = httpsCallable<{includeProjects?: boolean} | {warmup: true}, unknown>(fns, 'timetracking-context', interactive);
export const timerAccept = httpsCallable<unknown, unknown>(fns, 'timetracking-accept', interactive);
export const timerRetry = httpsCallable<{operationId: string}, unknown>(fns, 'timetracking-retry');
export const timerReplace = httpsCallable<unknown, unknown>(fns, 'timetracking-replace');
export const timerClear = httpsCallable<unknown, unknown>(fns, 'timetracking-clear');
export const timerAcknowledgeLegacy = httpsCallable<{queueId: string; remoteChecked: true}, unknown>(fns, 'timetracking-acknowledgelegacy');

export const timerAcknowledge = httpsCallable<{operationId: string} & ({remoteChecked: true} | {readingChecked: true}), unknown>(fns, 'timetracking-acknowledge', interactive);
export const timerSweep = httpsCallable<Record<string, never>, {processed:number}>(fns, 'timetracking-sweep', { timeout: SWEEP_TIMEOUT_MS });
