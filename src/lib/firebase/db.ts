import { diagnosticSnapshot } from './diagnosticSnapshot.ts';
import {
  clearIndexedDbPersistence,
  collection,
  collectionGroup,
  doc,
  terminate,
  query,
  where,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  getDoc,
  getDocFromCache,
  getDocsFromServer,
  runTransaction,
  writeBatch,
  arrayUnion,
  increment,
  Timestamp,
  serverTimestamp,
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentMultipleTabManager,
  type DocumentData,
  persistentSingleTabManager,
  type FirestoreError,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { derived, get, type Readable, type Unsubscriber } from 'svelte/store';
import { FirebaseError } from 'firebase/app';
import { app } from './index.ts';
import { auth } from './auth.ts';
import { issueReportPayload, type IssueInput } from '../utils/issueReport.ts';
import { addError } from '../stores/errors.ts';
import { cachedReadable, type CachedReadableOptions } from '../stores/cached-readable.ts';
import { recordPerf } from '../launch-timing.ts';
import { finishedAtPatch, isFinished } from '../utils/finished.ts';
import { isReadingActivity, readOrderMillis } from '../utils/lastRead.ts';
import { chunkPlanWrites } from '../utils/readingPlan.ts';
import { joinPersonName } from '../utils/authors.ts';
import { MAX_BOOK_AUTHORS } from '../utils/bookForm.ts';
import { invokeReportedWrite } from '../utils/offlineWrite.ts';
import { forgetProfileStaleMarks, markProfileStale, profileChangeLanded } from '../utils/profileStale.ts';
import { deviceTimeZone, readingZoneLedger, type ReadingZone } from '../utils/readingZones.ts';
import {
  createReadingSessionWriteStore,
  queueReadingSessionDelete,
  queueReadingSessionUpdate,
} from './readingSessionWrites.ts';
import type {
  Author,
  AuthorChip,
  ExistingAuthorChip,
  UnresolvedAuthorChip,
} from '../interfaces/author.ts';
import type { ActiveTimer, Book } from '../interfaces/book.ts';
import type { CatalogSelection, EditionWordEstimate } from '../interfaces/catalog.ts';
import type { BookMetadata } from '../interfaces/metadata.ts';
import type {
  PlanEntry,
  PlanSnapshot,
  PlannedAuthor,
  PlannedEntry,
  ReadingPlanSettings,
} from '../interfaces/readingPlan.ts';
import type {
  Profile,
  ProfileDiscovery,
  ProfileLink,
  ProfilePayload,
  ProfileView,
} from '../interfaces/profile.ts';
import type { BookUpdate, ReadingSession } from '../interfaces/reading.ts';
import { resolveProfileView } from '../utils/profileRead.ts';
import {
  createProfileWriteStore,
  renameProfile as renameProfileWrite,
  updateProfile as updateProfileWrite,
  type ProfileRename,
  type ProfileUpdate,
} from './profileWrites.ts';
import {
  decodeCatalogAuthor,
  decodeBook,
  decodeEditionWordEstimate,
  decodeBookUpdate,
  decodePlanEntry,
  decodeReadingPlanSettings,
  decodeReadingZones,
  decodeProfile,
  decodeProfileDiscovery,
  profileView,
  decodeUser,
  type UserDocument,
} from './decoders.ts';
import { snapshotDecoder, wholeSnapshotDecoder } from './snapshotDecode.ts';
import { LISTENER_FAILED, ListenerStates, type ListenerState } from './listenerState.ts';
export type { ListenerState } from './listenerState.ts';
import { recentReadingQuery } from './recentReadingQuery.ts';
import {
  EditionServerReads,
  LEGACY_WORD_ESTIMATE_REFRESH_KEY,
  readTrackedEdition,
  WORD_ESTIMATE_SERVER_READS_KEY,
} from './wordEstimateReads.ts';
import { reloadOnFirestoreAssertion } from './firestoreRecovery.ts';
import { ownsCacheOutright } from './cacheOwnership.ts';
import { nativeShell } from '../native/shell.ts';
import { emulatorPorts } from './emulatorPorts.ts';

// Persistent local cache makes the app work offline: snapshots serve from
// IndexedDB and writes queue locally, syncing when connectivity returns.
// The installed iPhone/iPad app and the iPhone app's shell take single-tab
// ownership of the cache; browser tabs and Mac web apps keep multi-tab sync
// (cacheOwnership.ts).
// Node has a navigator of its own (server rendering in dev) but no window.
const singleWindow = typeof window !== 'undefined'
  && ownsCacheOutright(navigator as Navigator & { standalone?: boolean }, nativeShell() !== null);
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: singleWindow
      ? persistentSingleTabManager({ forceOwnership: true })
      : persistentMultipleTabManager(),
  }),
});
reloadOnFirestoreAssertion();
const readingSessionWriteStore = createReadingSessionWriteStore(db);
const profileWriteStore = createProfileWriteStore(db);

// Migration-rehearsal hook (MIGRATIONS.md): VITE_EMULATOR=1 npm run dev
// points the dev client at the local emulators to exercise real client
// code against migrated snapshot data. DEV-gated so it cannot ship.
if (import.meta.env.DEV && import.meta.env.VITE_EMULATOR) {
  connectFirestoreEmulator(db, '127.0.0.1', emulatorPorts(import.meta.env).firestore);
}

// Sign-out tail (SEC-004): terminate the client, drop the IndexedDB
// mirror, and land on the front page with a clean reload — terminate()
// invalidates every listener this module handed out, so the only way
// back is a fresh document. clearIndexedDbPersistence refuses while
// another tab holds the cache (multi-tab persistence); that tab keeps
// its mirror until it closes, which nothing here can change, so the
// refusal is logged and the reload proceeds.
export async function clearLocalData(): Promise<void> {
  // Account-scoped sweep-dedup state (togglStuckReported:<uid>) lives in
  // localStorage and must not survive a sign-out either (review F5).
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('togglStuckReported:')) localStorage.removeItem(key);
  }
  forgetProfileStaleMarks();
  try {
    await terminate(db);
    await clearIndexedDbPersistence(db);
  } catch (error) {
    // clearIndexedDbPersistence refuses while another tab holds the
    // multi-tab persistence lease. That tab keeps the mirror until every
    // tab is closed — a silent console.warn hid exactly the shared-device
    // residual SEC-004 exists to close (review F1), so tell the user.
    console.warn('local cache not cleared', error);
    alert(
      'Signed out, but the locally cached data could not be cleared — ' +
      'another tab of this app is probably open. Close every tab of this ' +
      'site to remove the cached data from this device.',
    );
  } finally {
    location.replace('/');
  }
}

// The stalled-Toggl-sync sweep runs once per signed-in account per session,
// not once globally: this tab can switch accounts without a reload.

// With the persistent cache, listeners never error on network loss (they
// serve from IndexedDB), so anything reaching this callback is a real
// problem (e.g. permission-denied) that would otherwise render empty lists.
// The listener is dead after this fires; the banner is the only signal.
// Log the full error too: supplying an observer mutes the SDK's own console
// output, which carries details like index-creation URLs.
const listenError = (label: string) => (error: FirestoreError) => {
  console.error(error);
  addError(`Couldn't ${label} (${error.code}).`);
  logIssue({ level: 'error', event: 'firestore.listener_failed', message: `Couldn't ${label}`, code: error.code });
};

// Firestore's IndexedDB cache survives reloads, but each new listener still
// delivers its first snapshot asynchronously. Keep one store per query in
// module memory so route remounts can render the last snapshot immediately.
// cachedReadable stops unused Firestore listeners while retaining their data.
const userStores = new Map<string, Readable<UserDocument | null | undefined>>();
const booksStores = new Map<string, Readable<Book[]>>();
const allBooksStores = new Map<string, Readable<Book[] | undefined>>();
const profileStores = new Map<string, Readable<Profile | null | undefined>>();
const profileDiscoveryStores = new Map<string, Readable<ProfileDiscovery | null | undefined>>();
const bookSharingStores = new Map<string, Readable<BookSharingSettings | null | undefined>>();
const bookUpdatesStores = new Map<string, Readable<BookUpdate[]>>();
const allReadingSessionsStores = new Map<string, Readable<BookUpdate[] | undefined>>();
const recentReadingStores = new Map<string, Readable<BookUpdate[] | undefined>>();
// Each state listener's state (listenerState.ts): loading, failed, or the
// metadata of its latest decoded snapshot.
const historyStates = new ListenerStates();
const recentReadingStates = new ListenerStates();
const allBooksStates = new ListenerStates();
const profileStates = new ListenerStates();
const catalogAuthorsStates = new ListenerStates();
// The error path of a listener with a state. The listener is dead once its
// error fires, so its state must stop vouching for the data it left behind
// (/me's publish gate would otherwise stay open on frozen data) and must
// not read as loading either: nothing more will arrive.
function listenErrorWithState(label: string, states: ListenerStates, key: string) {
  const report = listenError(label);
  return (error: FirestoreError) => {
    states.fail(key);
    report(error);
  };
}
const readingPlanStores = new Map<string, Readable<PlanSnapshot<PlanEntry[]> | undefined>>();
// One read per edition per session; across sessions the local cache answers
// first, and each edition goes to the server at most once a day
// (wordEstimateReads.ts). The stamps are loaded on the first read.
const wordEstimateReads = new Map<string, Promise<EditionWordEstimate | null>>();
let wordEstimateServerReads: EditionServerReads | undefined;
const readingPlanSettingsStores = new Map<string, Readable<ReadingPlanSettings | null | undefined>>();
// The reader's time zones (utils/readingZones.ts): the store, its state,
// and the write path's ledger, which the listener keeps up to date and
// every statistics-changing write tells where it was made
// (refreshesProfile).
const readingZonesStores = new Map<string, Readable<ReadingZone[] | undefined>>();
const readingZonesStates = new ListenerStates();
const zoneLedger = readingZoneLedger((uid, { since, timeZone }) => {
  // Its own write, not part of the one it accompanies: an entry the server
  // refuses must not take a reading session down with it. Reported where
  // it is written (recordReadingZone).
  void Database.recordReadingZone({ userId: uid, since, timeZone }).then(undefined, () => {});
});
const CATALOG_AUTHORS_KEY = 'catalog';
const HISTORY_LISTENER_GRACE_MS = 30_000;
const MAX_BOOK_UPDATE_STORES = 10;
const storedDecoder = <T>(decode: (id: string, data: DocumentData, path: string) => T) =>
  snapshotDecoder((docSnap: QueryDocumentSnapshot<DocumentData>) =>
    decodeStored(() => decode(docSnap.id, docSnap.data(), docSnap.ref.path)),
  );

const catalogAuthorsStore: Readable<Author[] | undefined> = cachedReadable<Author[] | undefined>(
  undefined,
  (set) => {
    const decode = storedDecoder(decodeCatalogAuthor);
    // Metadata changes are delivered so /me can tell when the catalog is
    // server-confirmed; such a snapshot updates only the state.
    const stop = diagnosticSnapshot('authors', query(collection(db, 'catalogAuthors')), (snapshot) => {
      const authors = catalogAuthorsStates.recordDecode(CATALOG_AUTHORS_KEY, snapshot.metadata, () => decode(snapshot));
      if (authors === null) return;
      authors.sort((a, b) => (a.nameLower < b.nameLower ? -1 : a.nameLower > b.nameLower ? 1 : 0));
      set(authors);
    }, listenErrorWithState('load the author catalog', catalogAuthorsStates, CATALOG_AUTHORS_KEY), { includeMetadataChanges: true });
    return () => {
      stop();
      catalogAuthorsStates.stop(CATALOG_AUTHORS_KEY);
    };
  },
);
const catalogAuthorMapStore: Readable<ReadonlyMap<string, Author> | null> = derived(
  catalogAuthorsStore,
  (authors) => (authors === undefined ? null : new Map(authors.map((a) => [a.id, a]))),
);

type StoreStart<T> = (set: (value: T) => void) => Unsubscriber;

function cachedStore<T>(
  cache: Map<string, Readable<T>>,
  key: string,
  initialValue: T,
  start: StoreStart<T>,
  options?: CachedReadableOptions,
): Readable<T> {
  let store = cache.get(key);
  if (store === undefined) {
    store = cachedReadable(initialValue, start, options);
    cache.set(key, store);
  }
  return store;
}

// Report a warn/error event to the durable issue log the admin overview
// surfaces. The row is written by the telemetry-reportissue callable, not
// by this client: the callable pins uid to the caller, allowlists the event,
// bounds every field and counts reports per user (twenty an hour), so
// nothing here can flood the collection or the operator's feed (SEC-001,
// SEC-038). Signed-out clients report nothing (issueReportPayload). Never
// pass secrets in message/code, and prefer operation names over user
// content: the operator reads this log, so another user's book titles do
// not belong in it. Fire-and-forget with a console-only catch: a telemetry
// failure must never become user-visible (an addError here would put the
// callable's rejection text in the banner on every backend hiccup), and
// tests/issue-report.test.ts pins both this line and the session check
// below, since nothing else can import this module. There is no offline
// queue — a report made offline is dropped, not retried — and timestamps
// and retention are server-side.
export function logIssue(input: IssueInput): void {
  const payload = issueReportPayload(auth.currentUser !== null, input);
  if (payload === null) return;
  void import('./functions.ts')
    .then(({ reportIssue }) => {
      void reportIssue(payload).catch((error) => console.error('logIssue failed', error));
    })
    .catch((error) => console.error('logIssue load failed', error));
}

// Decoder failures are schema violations, not missing records. Keep them
// fail-loud so corrupt data can never be mistaken for an empty library or
// republished as zeroed profile statistics, but surface a visible error before
// rethrowing: exceptions raised inside an onSnapshot next callback do not flow
// to the listener's error callback.
function decodeStored<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    addError('Invalid data.');
    // Anonymous clients decode public profile JSON too; logIssue drops the
    // report when there is no session.
    logIssue({
      level: 'error',
      event: 'firestore.decode_failed',
      message: 'Invalid data.',
    });
    throw error;
  }
}

interface ProfileFields {
  userId: string;
  username: string;
  givenName: string;
  familyName: string;
  links: ProfileLink[];
  isPublic: boolean;
}

interface ProfileWrite extends ProfileFields, ProfilePayload {}

// Sharing is on by default (owner decision 2026-09-01); this document
// records an opt-out and the reader's time zone. Absent means on, in UTC.
export interface BookSharingSettings {
  enabled: boolean;
  timeZone: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface SetBookSharingInput {
  userId: string;
  enabled: boolean;
  timeZone: string;
  // Whether the document already exists: an update keeps createdAt (the
  // rules require it unchanged), a create stamps it.
  existing: boolean;
}

interface ProfileDiscoveryWrite {
  userId: string;
  username: string;
}

function decodeBookSharingSettings(value: unknown, path: string): BookSharingSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path}: expected an object.`);
  }
  const data = value as Record<string, unknown>;
  const keys = Object.keys(data).sort();
  const expected = ['createdAt', 'enabled', 'timeZone', 'updatedAt'];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${path}: expected only ${expected.join(', ')}.`);
  }
  if (typeof data.enabled !== 'boolean') {
    throw new TypeError(`${path}.enabled: expected a boolean.`);
  }
  if (typeof data.timeZone !== 'string' || data.timeZone.length === 0 || data.timeZone.length > 100) {
    throw new TypeError(`${path}.timeZone: expected a non-empty string of at most 100 characters.`);
  }
  if (!(data.createdAt instanceof Timestamp) || !(data.updatedAt instanceof Timestamp)) {
    throw new TypeError(`${path}: expected Firestore timestamps.`);
  }
  return {
    enabled: data.enabled,
    timeZone: data.timeZone,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

interface AddProfileLinkInput {
  userId: string;
  username: string;
  link: ProfileLink;
}

interface AddPageUpdateInput {
  userId: string;
  id: string;
  currentPage: number;
  previousPage: number;
  pageCount: number;
  title: string;
}

interface AddReadingInput extends AddPageUpdateInput {
  timeRead: number;
}

interface BookInputBase {
  userId: string;
  authorChips: AuthorChip[];
  title: string;
  pageCount: number;
  currentPage: number;
  isbn: string;
  metadata: BookMetadata;
}

interface AddBookInput extends BookInputBase {
  catalogLink: CatalogSelection | null;
}

interface UpdateBookInput extends BookInputBase {
  bookId: string;
  previouslyFinished: boolean;
  pageCountClampFrom: number | null;
  catalogLink?: CatalogSelection | null;
}

function catalogLinkFields(catalogLink: CatalogSelection | null) {
  if (catalogLink === null) {
    return {workId: null, editionId: null, matchMethod: null, linkedAt: null};
  }
  return {...catalogLink, linkedAt: Timestamp.now()};
}

interface UpdateReadingSessionInput {
  userId: string;
  bookId: string;
  session: ReadingSession;
  bookProgress: Pick<Book, 'currentPage' | 'currentPageUpdateId' | 'pageCount' | 'finished'>;
  timeRead: number;
  fromPage: number;
  toPage: number;
  title: string;
}

interface DeleteReadingSessionInput {
  userId: string;
  bookId: string;
  session: ReadingSession;
  bookProgress: Pick<Book, 'currentPage' | 'currentPageUpdateId' | 'pageCount' | 'finished'>;
  previousProgressUpdate: Pick<BookUpdate, 'id' | 'toPage'> | null;
  // lastReadAtAfterDelete(...) computed by the modal from the loaded rows.
  lastReadAtPatch: { lastReadAt: Timestamp | null } | Record<string, never>;
  title: string;
}

function storedAuthorIds(chips: AuthorChip[]): string[] {
  if (chips.length > MAX_BOOK_AUTHORS) {
    throw new Error(`A personal book may have at most ${MAX_BOOK_AUTHORS} authors.`);
  }
  const ids = chips.map((chip) => {
    if (chip.id === null) throw new Error('Resolve each new author before saving the book.');
    if ('unresolved' in chip) throw new Error('Replace each unresolved author before saving the book.');
    return chip.id;
  });
  if (new Set(ids).size !== ids.length) {
    throw new Error('A personal book cannot reference the same author twice.');
  }
  return ids;
}

// The public projection reads (inline bootstrap, /profiles/<username>.json)
// live in profile-public.ts so the anonymous profile page loads without this
// module, Firestore or Auth.
import { fetchPublicProfile } from '../profile-public.ts';

// The usernames of the signed-in user's own profile documents as last
// confirmed by the server through the getMyProfile listener (the app
// prefetch attaches it on private routes, so this is populated after a
// visit to /me or the library, not on a cold /profiles load): absent until
// a server snapshot has arrived, an empty set when they have none. Only
// server snapshots count — an offline or cache-only snapshot can be empty
// or stale and must not make the owner's own page unreachable — and the
// entry is dropped with the listener. Lets getProfile skip a Firestore
// read that rules would deny for someone else's page; unknown keeps the
// try-then-fall-through order, so the skip can only save a read.
const ownProfileUsernames = new Map<string, Set<string>>();

class Database {
  // Existing catalog authors remain fully offline-capable. A genuinely new
  // author needs one bounded callable so clients cannot edit or merge shared
  // catalog documents directly. The response order matches the new-chip order
  // and ensureCatalogAuthors rejects a response of any other length, so the
  // ids line up positionally. Two chips can name the same author, in which
  // case the catalog answers with one id twice and the duplicate is dropped.
  static async resolveBookAuthors(chips: AuthorChip[]): Promise<AuthorChip[]> {
    if (chips.length > MAX_BOOK_AUTHORS) {
      throw new Error(`A personal book may have at most ${MAX_BOOK_AUTHORS} authors.`);
    }
    const newChips = chips.filter((chip) => chip.id === null);
    if (newChips.length === 0) return chips;
    const { ensureCatalogAuthors } = await import('./functions.ts');
    const response = await ensureCatalogAuthors({
      authors: newChips.map((chip) => ({
        canonicalName: chip.kind === 'person' ? joinPersonName(chip) : chip.name.trim().replace(/\s+/g, ' '),
        sortName: chip.kind === 'person' ? chip.familyName.trim().replace(/\s+/g, ' ') : chip.name.trim().replace(/\s+/g, ' '),
        kind: chip.kind,
      })),
    });
    let newIndex = 0;
    const seen = new Set<string>();
    const resolved: AuthorChip[] = [];
    for (const chip of chips) {
      const entry: ExistingAuthorChip | UnresolvedAuthorChip = chip.id === null
        ? {id: response.authorIds[newIndex++], name: chip.name}
        : chip;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      resolved.push(entry);
    }
    return resolved;
  }

  // Returns a Svelte store that listens to the user document.
  // Starts as undefined (loading) so consumers can distinguish "not yet
  // loaded" from the first snapshot; user docs always exist (created by
  // the createUserDocument auth trigger).
  static getUser(userId: string): Readable<UserDocument | null | undefined> {
    return cachedStore(userStores, userId, undefined, (set) => (
      diagnosticSnapshot('user', doc(db, 'users', userId), (snapshot) => {
        set(snapshot.exists()
          ? decodeStored(
            () => decodeUser(snapshot.data(), snapshot.ref.path),
          )
          : null);
      }, listenError('load your profile'))
    ));
  }

  // Returns a Svelte store that listens to book updates
  static getBooks(userId: string, finished: boolean): Readable<Book[]> {
    const key = `${userId}:${finished}`;
    let store = booksStores.get(key);
    if (store === undefined) {
      store = derived(this.getAllBooks(userId), (books) => (
        // Newest reading activity first (utils/lastRead.ts); never
        // updatedAt, which moves on every metadata edit.
        (books ?? [])
          .filter((book) => book.finished === finished)
          .toSorted((a, b) => readOrderMillis(b) - readOrderMillis(a))
      ));
      booksStores.set(key, store);
    }
    return store;
  }

  // Returns a Svelte store with all books (for statistics). Deliberately
  // unordered: orderBy('createdAt') silently omits documents that lack the
  // field, and books created by early versions of the app do — which made
  // this store, and every statistic derived from it, quietly undercount.
  // Nothing downstream depends on the order.
  //
  // Starts as undefined (loading, getUser convention): the Me page's
  // profile sync must be able to tell "no snapshot yet" from "library is
  // empty", or it would publish zeroed stats on every page load.
  //
  // Metadata changes are delivered so getAllBooksState can report when the
  // library is server-confirmed; a snapshot that changes no book updates
  // only that state, and unchanged books keep their objects.
  static getAllBooks(userId: string): Readable<Book[] | undefined> {
    return cachedStore(allBooksStores, userId, undefined, (set) => {
      const q = query(collection(db, 'users', userId, 'books'));
      const decode = storedDecoder(decodeBook);

      const stop = diagnosticSnapshot('books', q, (snapshot) => {
        const books = allBooksStates.recordDecode(userId, snapshot.metadata, () => decode(snapshot));
        if (books !== null) set(books);
      }, listenErrorWithState('load your books', allBooksStates, userId), { includeMetadataChanges: true });
      return () => {
        stop();
        allBooksStates.stop(userId);
      };
    });
  }

  static getAllBooksState(userId: string): Readable<ListenerState> {
    return allBooksStates.read(userId);
  }

  // The shared author catalog, for autocomplete and the book-list join. One
  // store for everyone: the catalog is not per-user, and the whole collection
  // is listened to on purpose — it is bounded at 1000 documents (a few
  // hundred KB at realistic sizes; see catalogLimits.ts), and autocomplete
  // needs all of them locally. If the bound ever rises with scan
  // pagination, this listener must become lazy. Deliberately unordered (see
  // getAllBooks for why orderBy is a trap); sorted client-side. Starts as
  // undefined (loading, getUser convention) so the join can distinguish
  // "not yet loaded" from an empty collection.
  static getAuthors(): Readable<Author[] | undefined> {
    return catalogAuthorsStore;
  }

  static getAuthorMap(): Readable<ReadonlyMap<string, Author> | null> {
    return catalogAuthorMapStore;
  }

  static getAuthorsState(): Readable<ListenerState> {
    return catalogAuthorsStates.read(CATALOG_AUTHORS_KEY);
  }

  // The signed-in user's own public profile doc, found by uid because the
  // username is the doc id and only the doc itself records the mapping.
  // The rules restrict list to uid == auth.uid, which this query provably
  // satisfies. undefined → loading, null → no profile (getUser convention).
  // Metadata changes are delivered so getMyProfileState can report when
  // the profile is server-confirmed; a snapshot that changes no document
  // updates only that state.
  static getMyProfile(userId: string): Readable<Profile | null | undefined> {
    return cachedStore(profileStores, userId, undefined, (set) => {
      const q = query(collection(db, 'profiles'), where('uid', '==', userId));
      // updatedAt is a serverTimestamp(); the optimistic local snapshot
      // would otherwise carry null until the server acknowledges.
      const decode = wholeSnapshotDecoder((snapshot: QuerySnapshot<DocumentData>) => {
        const profileDoc = snapshot.docs[0];
        return profileDoc
          ? decodeStored(
            () => decodeProfile(
              profileDoc.id,
              profileDoc.data({ serverTimestamps: 'estimate' }),
              profileDoc.ref.path,
            ),
          )
          : null;
      });

      const stop = diagnosticSnapshot('profile', q, (snapshot) => {
        if (!snapshot.metadata.fromCache) {
          ownProfileUsernames.set(userId, new Set(snapshot.docs.map((d) => d.id)));
        }
        const decoded = profileStates.recordDecode(userId, snapshot.metadata, () => decode(snapshot));
        if (decoded !== null) set(decoded.value);
      }, listenErrorWithState('load your public profile', profileStates, userId), { includeMetadataChanges: true });
      return () => {
        stop();
        ownProfileUsernames.delete(userId);
        profileStates.stop(userId);
      };
    });
  }

  static getMyProfileState(userId: string): Readable<ListenerState> {
    return profileStates.read(userId);
  }

  // One-shot read for the /profiles/<username> page; null when the profile
  // doesn't exist or isn't visible to this viewer, and the two are
  // deliberately indistinguishable on every read path (a create attempt is
  // the one place a taken username is distinguishable from a free one —
  // first-writer-wins needs that). Public profiles are served by the
  // publicweb function as /profiles/<username>.json — CDN- and
  // instance-cached, no uid on the wire — so a stranger never reads the
  // raw document (SEC-019); the rules allow profile gets only to the owner.
  // A signed-in viewer asks Firestore first unless their own listener has
  // already shown the username is not theirs: the own read succeeds only
  // for their own profile, public or private, and gives the owner a fresh
  // copy instead of a cached one. No listener — a shared link is a snapshot
  // view.
  static async getProfile(username: string): Promise<ProfileView | null> {
    // The owner-vs-public decision reads auth.currentUser, so wait for the
    // session to finish restoring — but only here, not on the public fast
    // path (getPublicProfile), so a public profile still loads without it.
    await auth.authStateReady();
    const viewer = auth.currentUser;
    const own = viewer === null ? undefined : ownProfileUsernames.get(viewer.uid);
    const mayOwn = viewer !== null && (own === undefined || own.has(username));
    return resolveProfileView(
      mayOwn,
      () => Database.getOwnProfile(username),
      () => fetchPublicProfile(username),
    );
  }

  // Word Counter estimates for these editions, keyed by edition id; an
  // edition without one is absent. Readers may get an edition but not list
  // the collection, so this is one read per edition: from the local cache
  // when it has the edition, from the server on a miss or once the
  // edition's daily server read is due (wordEstimateReads.ts). The rules
  // refuse an edition whose work is hidden or merged, which counts as
  // unmeasured; a refusal is never stamped, so a copy cached before the
  // refusal is never served and the server is asked again each session.
  // An edition unreachable offline is left out and asked again next time.
  static async getWordEstimates(editionIds: readonly string[]): Promise<Map<string, EditionWordEstimate>> {
    if (wordEstimateServerReads === undefined) {
      localStorage.removeItem(LEGACY_WORD_ESTIMATE_REFRESH_KEY);
      wordEstimateServerReads = new EditionServerReads(localStorage.getItem(WORD_ESTIMATE_SERVER_READS_KEY));
    }
    const started = performance.now();
    const serverReads = wordEstimateServerReads;
    const now = Date.now();
    const WORD_ESTIMATE_CONCURRENCY = 10;
    const results = new Array<EditionWordEstimate | null>(editionIds.length);
    let nextIndex = 0;
    let memoHits = 0;
    let serverHits = 0;
    const readOne = (editionId: string): Promise<EditionWordEstimate | null> => {
      let read = wordEstimateReads.get(editionId);
      if (read !== undefined) {
        memoHits += 1;
        return read;
      }
      const ref = doc(db, 'editions', editionId);
      read = readTrackedEdition(serverReads, editionId, now, {
        cache: () => getDocFromCache(ref),
        server: () => getDoc(ref),
        servedFromCache: (snapshot) => snapshot.metadata.fromCache,
        missingFromCache: (error) => error instanceof FirebaseError && error.code === 'unavailable',
        denied: (error) => error instanceof FirebaseError && error.code === 'permission-denied',
        unreachable: (error) => error instanceof FirebaseError && error.code === 'unavailable',
      }).then((outcome) => {
        if (outcome.kind === 'unreachable') wordEstimateReads.delete(editionId);
        if (outcome.kind === 'read' && outcome.fromServer) serverHits += 1;
        if (outcome.kind !== 'read' || !outcome.snapshot.exists()) return null;
        const { snapshot } = outcome;
        return decodeStored(() => decodeEditionWordEstimate(snapshot.data(), snapshot.ref.path));
      });
      wordEstimateReads.set(editionId, read);
      return read;
    };
    const workers = Array.from({ length: Math.min(WORD_ESTIMATE_CONCURRENCY, editionIds.length) }, async () => {
      while (nextIndex < editionIds.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await readOne(editionIds[index]!);
      }
    });
    await Promise.all(workers);
    const stamps = serverReads.takeChanges(Date.now());
    if (stamps !== null) localStorage.setItem(WORD_ESTIMATE_SERVER_READS_KEY, stamps);
    const estimates = new Map<string, EditionWordEstimate>();
    editionIds.forEach((editionId, index) => {
      const estimate = results[index];
      if (estimate !== null) estimates.set(editionId, estimate);
    });
    if (editionIds.length > 0) {
      recordPerf('word-estimates', performance.now() - started, { requested: editionIds.length, memoHits, serverReads: serverHits });
    }
    return estimates;
  }

  static async getOwnProfile(username: string): Promise<ProfileView | null> {
    const snapshot = await getDoc(doc(db, 'profiles', username)).catch((error) => {
      if (error instanceof FirebaseError && error.code === 'permission-denied') return null;
      throw error;
    });
    return snapshot?.exists()
      ? profileView(decodeStored(
        () => decodeProfile(snapshot.id, snapshot.data(), snapshot.ref.path),
      ))
      : null;
  }

  static getProfileDiscovery(username: string): Readable<ProfileDiscovery | null | undefined> {
    return cachedStore(profileDiscoveryStores, username, undefined, (set) => (
      diagnosticSnapshot('discovery', doc(db, 'profileDiscovery', username), (snapshot) => {
        // createdAt is a serverTimestamp(); the optimistic local snapshot
        // would otherwise carry null until the server acknowledges.
        set(snapshot.exists()
          ? decodeStored(
            () => decodeProfileDiscovery(
              snapshot.data({ serverTimestamps: 'estimate' }),
              snapshot.ref.path,
            ),
          )
          : null);
      }, listenError('load your profile search setting'))
    ));
  }

  // Per-book sharing is separate from the profile document because cached
  // clients replace profiles wholesale. null means no document: sharing on,
  // day boundaries in UTC until a time zone is stored.
  static getBookSharingSettings(userId: string): Readable<BookSharingSettings | null | undefined> {
    return cachedStore(bookSharingStores, userId, undefined, (set) => (
      diagnosticSnapshot('sharing', doc(db, 'users', userId, 'settings', 'bookSharing'), (snapshot) => {
        set(snapshot.exists()
          ? decodeStored(() => decodeBookSharingSettings(
            snapshot.data({ serverTimestamps: 'estimate' }),
            snapshot.ref.path,
          ))
          : null);
      }, listenError('load your book-sharing setting'))
    ));
  }

  static setBookSharing({ userId, enabled, timeZone, existing }: SetBookSharingInput): Promise<void> {
    const ref = doc(db, 'users', userId, 'settings', 'bookSharing');
    if (existing) return updateDoc(ref, { enabled, timeZone, updatedAt: serverTimestamp() });
    return setDoc(ref, {
      enabled,
      timeZone,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  // setDoc, not addDoc: the username is the doc id. If the username is
  // already taken the rules evaluate this as an update of someone else's
  // doc and reject it, so the caller sees permission-denied and reports
  // "taken" inline — which is why this method is not in writeLabels.
  // isPublic is the explicit share checkbox; profiles are born private.
  // updatedAt is serverTimestamp(): the rules pin it to request.time
  // because the shared sitemap publishes it as <lastmod>. The ownership
  // record travels in the same batch — the rules allow one profile per
  // account, keyed by that record (SEC-032).
  static async createProfile({ userId, username, givenName, familyName, links, isPublic, stats, records, years, days }: ProfileWrite): Promise<void> {
    const batch = writeBatch(db);
    batch.set(doc(db, 'profiles', username), {
      uid: userId,
      public: isPublic,
      givenName,
      familyName,
      links,
      stats,
      records,
      years,
      days,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'profileOwners', userId), { username });
    await batch.commit();
  }

  // Only what the user changed, plus fresh stats when the inputs are
  // server-confirmed (profileWrites.ts).
  static updateProfile(input: ProfileUpdate): Promise<void> {
    return updateProfileWrite(profileWriteStore, input);
  }

  static async enableProfileDiscovery({ userId, username }: ProfileDiscoveryWrite): Promise<void> {
    // Idempotent by design. Rules forbid updating a marker (allow update:
    // false), and a setDoc over an existing document is an update, not a
    // create — so a blind create is a permanent permission-denied whenever
    // the marker already exists but a stale local cache showed it absent.
    // The transaction reads the server copy, bypassing that cache, and
    // creates only when the marker is genuinely missing.
    await runTransaction(db, async (tx) => {
      const ref = doc(db, 'profileDiscovery', username);
      const existing = await tx.get(ref);
      if (existing.exists()) return;
      tx.set(ref, { uid: userId, createdAt: serverTimestamp() });
    });
  }

  static disableProfileDiscovery({ username }: ProfileDiscoveryWrite): Promise<void> {
    return deleteDoc(doc(db, 'profileDiscovery', username));
  }

  // Target only the link being added: a full-profile rewrite built from a
  // listener snapshot could overwrite a link accepted concurrently by
  // another client. arrayUnion also deduplicates an exact repeated click.
  static addProfileLink({ username, link }: AddProfileLinkInput): Promise<void> {
    return updateDoc(doc(db, 'profiles', username), {
      links: arrayUnion(link),
      updatedAt: serverTimestamp(),
    });
  }

  // A transaction over the server's copy of the old doc and its search
  // marker (profileWrites.ts).
  static renameProfile(input: ProfileRename): Promise<void> {
    return renameProfileWrite(
      profileWriteStore,
      (username, data, path) => decodeStored(() => decodeProfile(username, data, path)),
      input,
    );
  }

  static async deleteProfile({ userId, username }: ProfileDiscoveryWrite): Promise<void> {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'profiles', username));
    batch.delete(doc(db, 'profileDiscovery', username));
    batch.delete(doc(db, 'profileOwners', userId));
    await batch.commit();
  }

  static async addPageUpdate({ userId, id, currentPage, previousPage, pageCount }: AddPageUpdateInput): Promise<void> {
    const batch = writeBatch(db);
    const bookRef = doc(db, 'users', userId, 'books', id);
    const updateRef = doc(collection(db, 'users', userId, 'books', id, 'updates'));
    const now = Timestamp.now();
    const row = {
      type: 'update' as const,
      fromPage: previousPage,
      toPage: currentPage,
      pagesRead: currentPage - previousPage,
    };

    // Add the update document. Client timestamps, not serverTimestamp():
    // offline writes sync hours later and would otherwise be stamped with
    // the reconnect time, landing on the wrong day in the heatmap.
    batch.set(updateRef, {
      owner: doc(db, 'users', userId),
      book: bookRef,
      ...row,
      updatedAt: now,
      createdAt: now,
    });

    // Update book with new currentPage and updatedAt. A forward page
    // update is reading and stamps lastReadAt with the row's own instant;
    // a backward correction is not (utils/lastRead.ts).
    batch.update(bookRef, {
      currentPage,
      currentPageUpdateId: updateRef.id,
      finished: isFinished(currentPage, pageCount),
      ...finishedAtPatch(
        isFinished(previousPage, pageCount),
        isFinished(currentPage, pageCount),
        now,
      ),
      ...(isReadingActivity(row) ? { lastReadAt: now } : {}),
      updatedAt: now,
    });

    await batch.commit();
  }

  static async addReading({ userId, id, previousPage, currentPage, timeRead, pageCount }: AddReadingInput): Promise<void> {
    const batch = writeBatch(db);
    const bookRef = doc(db, 'users', userId, 'books', id);
    const ownerRef = doc(db, 'users', userId);
    const sessionRef = doc(collection(db, 'users', userId, 'books', id, 'updates'));

    const pagesRead = currentPage - previousPage;
    const now = Timestamp.now();

    // Add the reading session document. Client timestamps so sessions
    // logged offline keep the day they actually happened (see addPageUpdate).
    batch.set(sessionRef, {
      owner: ownerRef,
      book: bookRef,
      type: 'reading',
      timeRead,
      fromPage: previousPage,
      toPage: currentPage,
      pagesRead,
      updatedAt: now,
      createdAt: now,
    });

    // Update book with incremented aggregates. A session is reading by
    // definition: lastReadAt takes the row's own instant.
    batch.update(bookRef, {
      currentPage,
      currentPageUpdateId: sessionRef.id,
      finished: isFinished(currentPage, pageCount),
      ...finishedAtPatch(
        isFinished(previousPage, pageCount),
        isFinished(currentPage, pageCount),
        now,
      ),
      pagesRead: increment(pagesRead),
      timeRead: increment(timeRead),
      lastReadAt: now,
      updatedAt: now,
    });

    await batch.commit();
  }

  // Books reference authors by id only; names live in the shared catalog and
  // are joined client-side (bookAuthors). updateBook also deletes the
  // legacy author/authors fields, so their presence on any doc proves an
  // old client wrote it last — the invariant the legacy-wins read rule
  // and the migration re-run policy both stand on.
  static addBook({ userId, authorChips, title, pageCount, currentPage, isbn, metadata, catalogLink }: AddBookInput): Promise<void> {
    const authorIds = storedAuthorIds(authorChips);
    const batch = writeBatch(db);
    const ownerRef = doc(db, 'users', userId);
    const bookRef = doc(collection(db, 'users', userId, 'books'));

    batch.set(bookRef, {
      authorIds,
      currentPage,
      currentPageUpdateId: null,
      finished: isFinished(currentPage, pageCount),
      finishedAt: isFinished(currentPage, pageCount) ? Timestamp.now() : null,
      lastReadAt: null,
      owner: ownerRef,
      pageCount,
      pagesRead: 0,
      timeRead: 0,
      title,
      isbn,
      ...catalogLinkFields(catalogLink),
      // ISBN-derived metadata (utils/bookMetadata.ts shape), defaults when
      // the caller never looked the ISBN up.
      ...metadata,
      updatedAt: Timestamp.now(),
      createdAt: Timestamp.now(),
    });

    return batch.commit();
  }

  static updateBook({ userId, bookId, authorChips, title, pageCount, currentPage, previouslyFinished, pageCountClampFrom, isbn, metadata, catalogLink }: UpdateBookInput): Promise<void> {
    const authorIds = storedAuthorIds(authorChips);
    const batch = writeBatch(db);
    const bookRef = doc(db, 'users', userId, 'books', bookId);
    let correctionId: string | null = null;
    if (pageCountClampFrom !== null) {
      const correctionRef = doc(collection(db, 'users', userId, 'books', bookId, 'updates'));
      correctionId = correctionRef.id;
      batch.set(correctionRef, {
        owner: doc(db, 'users', userId),
        book: bookRef,
        type: 'update',
        fromPage: pageCountClampFrom,
        toPage: currentPage,
        pagesRead: currentPage - pageCountClampFrom,
        updatedAt: Timestamp.now(),
        createdAt: Timestamp.now(),
      });
    }

    // Ordinarily metadata edits do not rewrite progress. Shrinking below the
    // rendered page creates a correlated correction row in the same batch.
    // Its fromPage is the optimistic-concurrency claim enforced by rules, so
    // a newer remote reading rejects the whole stale offline edit.
    batch.update(bookRef, {
      authorIds,
      author: deleteField(),
      authors: deleteField(),
      title,
      pageCount,
      ...(correctionId === null ? {} : {
        currentPage,
        currentPageUpdateId: correctionId,
      }),
      finished: isFinished(currentPage, pageCount),
      ...finishedAtPatch(previouslyFinished, isFinished(currentPage, pageCount), Timestamp.now()),
      isbn,
      ...(catalogLink === undefined ? {} : catalogLinkFields(catalogLink)),
      ...metadata,
      updatedAt: Timestamp.now(),
    });

    return batch.commit();
  }

  // Only deletes the book document; the deletebookupdates trigger cascades
  // to the updates subcollection server-side. Deleting the subcollection
  // here would be wrong offline: an offline getDocs silently returns only
  // whatever happens to be cached, orphaning the rest forever.
  static async deleteBook(
    userId: string,
    bookId: string,
    title: string,
    timer: ActiveTimer | null,
  ): Promise<void> {
    // A running timer is stopped or cleared through the timer lifecycle
    // first (bookDeletionPolicy); the rules refuse deleting a book with one.
    if (timer !== null) throw new Error('Stop the timer before deleting the book.');
    await deleteDoc(doc(db, 'users', userId, 'books', bookId));
  }

  static updateReadingSession({ userId, bookId, session, bookProgress, timeRead, fromPage, toPage }: UpdateReadingSessionInput): Promise<void> {
    // The modal can only submit a decoded session and book rendered by live
    // listeners. Planning from that state lets the batch enter Firestore's
    // local queue synchronously with no online transaction or cache read.
    // Rules correlate these deltas with the server's current session; a
    // stale cross-device edit rejects atomically on reconnect.
    return queueReadingSessionUpdate({
      firestore: readingSessionWriteStore,
      userId,
      bookId,
      sessionId: session.id,
      previous: session,
      book: bookProgress,
      next: { timeRead, fromPage, toPage },
    });
  }

  static deleteReadingSession({
    userId,
    bookId,
    session,
    bookProgress,
    previousProgressUpdate,
    lastReadAtPatch,
  }: DeleteReadingSessionInput): Promise<void> {
    return queueReadingSessionDelete({
      firestore: readingSessionWriteStore,
      userId,
      bookId,
      sessionId: session.id,
      previous: session,
      book: bookProgress,
      previousProgressUpdate,
      lastReadAtPatch,
    });
  }

  static getBookUpdates(userId: string, bookId: string): Readable<BookUpdate[]> {
    const key = `${userId}:${bookId}`;
    const store = cachedStore(bookUpdatesStores, key, [], (set) => {
      const decode = storedDecoder(decodeBookUpdate);
      return diagnosticSnapshot('book-updates', query(collection(db, 'users', userId, 'books', bookId, 'updates')), (snapshot) => {
        const decoded = decode(snapshot);
        if (decoded === null) return;
        set([...decoded].sort((a, b) =>
          (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0) || b.id.localeCompare(a.id),
        ));
      }, listenError('load reading sessions'));
    });
    bookUpdatesStores.delete(key);
    bookUpdatesStores.set(key, store);
    if (bookUpdatesStores.size > MAX_BOOK_UPDATE_STORES) {
      const oldest = bookUpdatesStores.keys().next().value;
      if (oldest !== undefined) bookUpdatesStores.delete(oldest);
    }
    return store;
  }

  // Get all update docs across all books for a user using collectionGroup:
  // 'reading' sessions plus page-only 'update' corrections. The analytics
  // need both — a page-only update can be what finishes a book — and the
  // 'in' filter rides the same owner+type composite index the equality
  // filter used. Starts as undefined (loading, getUser convention): the
  // Me page's profile sync must be able to tell "no snapshot yet" from "no
  // sessions", or it would blank the published heatmap on page load.
  static getAllReadingSessions(userId: string): Readable<BookUpdate[] | undefined> {
    return cachedStore(allReadingSessionsStores, userId, undefined, (set) => {
      const ownerRef = doc(db, 'users', userId);
      const q = query(
        collectionGroup(db, 'updates'),
        where('owner', '==', ownerRef),
        where('type', 'in', ['reading', 'update'])
      );

      const decode = storedDecoder(decodeBookUpdate);

      // Metadata changes are delivered too: a pending session's server
      // acknowledgement changes no document, but the state reports it. Such
      // a snapshot leaves the session list (and its identity) alone.
      const stop = diagnosticSnapshot('history', q, (snapshot) => {
        const sessions = historyStates.recordDecode(userId, snapshot.metadata, () => decode(snapshot));
        if (sessions !== null) set(sessions);
      }, listenErrorWithState('load reading sessions', historyStates, userId), { includeMetadataChanges: true });
      return () => {
        stop();
        historyStates.stop(userId);
      };
    }, {
      graceMs: HISTORY_LISTENER_GRACE_MS,
      shouldKeepWarm: () => get(historyStates.read(userId)) !== LISTENER_FAILED,
      onLifecycle: (event) => recordPerf('history-listener', undefined, { event }),
    });
  }

  static getReadingHistoryState(userId: string): Readable<ListenerState> {
    return historyStates.read(userId);
  }

  // The 'reading' sessions created since `since`: for the planner's daily
  // budget, budgetQueryStart(now) (readingPlan.ts), which changes once per
  // reading day. The full history is ~3.5k documents; this is a few dozen.
  // A page left open past midnight keeps a listener whose window starts a
  // day early until it re-anchors, which only adds sessions dailyBudget
  // ignores. The query is recentReadingQuery's.
  static getRecentReadingSessions(userId: string, since: Date): Readable<BookUpdate[] | undefined> {
    const key = `${userId}:${since.getTime()}`;
    if (!recentReadingStores.has(key)) {
      const prefix = `${userId}:`;
      for (const existingKey of recentReadingStores.keys()) {
        if (existingKey.startsWith(prefix)) recentReadingStores.delete(existingKey);
      }
    }
    return cachedStore(recentReadingStores, key, undefined, (set) => {
      const q = recentReadingQuery(collectionGroup(db, 'updates'), doc(db, 'users', userId), since);
      const decode = storedDecoder(decodeBookUpdate);
      const stop = diagnosticSnapshot('recent-history', q, (snapshot) => {
        const sessions = recentReadingStates.recordDecode(key, snapshot.metadata, () => decode(snapshot));
        if (sessions !== null) set(sessions);
      }, listenErrorWithState('load recent reading sessions', recentReadingStates, key), { includeMetadataChanges: true });
      return () => {
        stop();
        recentReadingStates.stop(key);
      };
    });
  }

  static getRecentReadingState(userId: string, since: Date): Readable<ListenerState> {
    return recentReadingStates.read(`${userId}:${since.getTime()}`);
  }

  // ---------------------------------------------------------------------
  // The to-read plan (docs/to-read-plan.md): private queue entries and the
  // reader's daily-minutes scenario. Forecasts are derived in the client;
  // nothing computed is stored.

  static getReadingPlan(userId: string): Readable<PlanSnapshot<PlanEntry[]> | undefined> {
    return cachedStore(readingPlanStores, userId, undefined, (set) => {
      const decode = storedDecoder(decodePlanEntry);
      let last: PlanSnapshot<PlanEntry[]> | undefined;
      return diagnosticSnapshot('plan', query(collection(db, 'users', userId, 'readingPlanEntries')), (snapshot) => {
        const decoded = decode(snapshot);
        const { fromCache, hasPendingWrites } = snapshot.metadata;
        if (decoded === null && last?.fromCache === fromCache && last.hasPendingWrites === hasPendingWrites) return;
        last = { value: decoded ?? last?.value ?? [], fromCache, hasPendingWrites };
        set(last);
      }, listenError('load your reading plan'), { includeMetadataChanges: true });
    });
  }

  static getReadingPlanSettings(userId: string): Readable<ReadingPlanSettings | null | undefined> {
    return cachedStore(readingPlanSettingsStores, userId, undefined, (set) => (
      diagnosticSnapshot('plan-settings', doc(db, 'users', userId, 'readingPlans', 'default'), (snapshot) => {
        set(snapshot.exists()
          ? decodeStored(() => decodeReadingPlanSettings(snapshot.data(), snapshot.ref.path))
          : null);
      }, listenError('load your reading plan settings'))
    ));
  }

  // Which clock each reading day is read on (utils/readingZones.ts). An
  // empty list: no document, so the device's clock. Metadata changes are
  // delivered so getReadingZonesState can report when the list is
  // server-confirmed: the publisher must not bucket days by a cached list
  // that lacks the entry another device just added.
  static getReadingZones(userId: string): Readable<ReadingZone[] | undefined> {
    return cachedStore(readingZonesStores, userId, undefined, (set) => {
      let delivered: string | null = null;
      const stop = diagnosticSnapshot('reading-zones', doc(db, 'users', userId, 'settings', 'readingZones'), (snapshot) => {
        const zones = readingZonesStates.recordDecode(userId, snapshot.metadata, () => (snapshot.exists()
          ? decodeStored(() => decodeReadingZones(snapshot.data(), snapshot.ref.path))
          : []));
        zoneLedger.loaded(userId, zones);
        // A snapshot that changes no entry updates only the state: a new
        // list would rerun every statistic on /me.
        const key = JSON.stringify(zones);
        if (key === delivered) return;
        delivered = key;
        set(zones);
      }, listenErrorWithState('load your reading time zones', readingZonesStates, userId), { includeMetadataChanges: true });
      return () => {
        stop();
        zoneLedger.stopped(userId);
        readingZonesStates.stop(userId);
      };
    });
  }

  static getReadingZonesState(userId: string): Readable<ListenerState> {
    return readingZonesStates.read(userId);
  }

  // Appends one entry. arrayUnion with merge creates the document for the
  // first entry, and the rules accept nothing but an append.
  static recordReadingZone({ userId, since, timeZone }: RecordReadingZoneInput): Promise<void> {
    return setDoc(
      doc(db, 'users', userId, 'settings', 'readingZones'),
      { zones: arrayUnion({ since: Timestamp.fromMillis(since), timeZone }) },
      { merge: true },
    );
  }

  static setReadingPlanScenario({ userId, dailyMinutesOverride }: SetReadingPlanScenarioInput): Promise<void> {
    return setDoc(doc(db, 'users', userId, 'readingPlans', 'default'), {
      dailyMinutesOverride,
      updatedAt: Timestamp.now(),
    });
  }

  // A new intention lands below the whole visible queue, so the books
  // displayed after the ranked rows get their positions in the same batch.
  static addPlannedEntry({ userId, rank, positionWrites, ...fields }: AddPlannedEntryInput): Promise<void> {
    const batches = planEntryBatches(userId, positionWrites);
    const batch = batches[batches.length - 1];
    batch.set(doc(collection(db, 'users', userId, 'readingPlanEntries')), {
      kind: 'planned',
      rank,
      manualMinutesPerPage: null,
      ...plannedEntryFields(fields),
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
    return commitAll(batches);
  }

  static updatePlannedEntry({ userId, entryId, ...fields }: UpdatePlannedEntryInput): Promise<void> {
    return updateDoc(doc(db, 'users', userId, 'readingPlanEntries', entryId), {
      ...plannedEntryFields(fields),
      updatedAt: Timestamp.now(),
    });
  }

  static removePlannedEntry({ userId, entryId }: RemovePlannedEntryInput): Promise<void> {
    return deleteDoc(doc(db, 'users', userId, 'readingPlanEntries', entryId));
  }

  // Ranks and estimates, one batch: a move is normally one document, and
  // positioning not-yet-saved books ahead of a drop rides along
  // (utils/readingPlan.ts planMove).
  static writePlanEntries({ userId, writes }: WritePlanEntriesInput): Promise<void> {
    return commitAll(planEntryBatches(userId, writes));
  }

  // Start reading: the personal book takes the entry's id and the entry
  // becomes its saved position, in one batch. The rules admit the
  // conversion only while the same batch creates the book, so a repeated
  // submission cannot mint a second book or reset progress.
  static startPlannedEntry({ userId, entry, authorChips, pageCount, currentPage }: StartPlannedEntryInput): Promise<void> {
    const authorIds = storedAuthorIds(authorChips);
    const batch = writeBatch(db);
    const ownerRef = doc(db, 'users', userId);
    batch.set(doc(db, 'users', userId, 'books', entry.id), {
      authorIds,
      currentPage,
      currentPageUpdateId: null,
      finished: isFinished(currentPage, pageCount),
      finishedAt: isFinished(currentPage, pageCount) ? Timestamp.now() : null,
      lastReadAt: null,
      owner: ownerRef,
      pageCount,
      pagesRead: 0,
      timeRead: 0,
      title: entry.title,
      isbn: entry.isbn,
      ...catalogLinkFields(entry.catalogLink),
      coverUrl: entry.coverUrl,
      publisher: entry.publisher,
      publishedDate: entry.publishedDate,
      subjects: entry.subjects,
      fiction: entry.fiction,
      language: entry.language,
      updatedAt: Timestamp.now(),
      createdAt: Timestamp.now(),
    });
    batch.update(doc(db, 'users', userId, 'readingPlanEntries', entry.id), {
      kind: 'book',
      updatedAt: Timestamp.now(),
      ...Object.fromEntries(PLANNED_ONLY_FIELDS.map((field) => [field, deleteField()])),
    });
    return batch.commit();
  }
}

interface RecordReadingZoneInput {
  userId: string;
  // Milliseconds since the epoch.
  since: number;
  timeZone: string;
}

interface SetReadingPlanScenarioInput {
  userId: string;
  dailyMinutesOverride: number | null;
}

interface PlannedEntryFieldsInput {
  title: string;
  authors: PlannedAuthor[];
  pageCount: number | null;
  isbn: string;
  metadata: BookMetadata;
  catalogLink: CatalogSelection | null;
}

interface AddPlannedEntryInput extends PlannedEntryFieldsInput {
  userId: string;
  rank: number;
  positionWrites: readonly PlanEntryWrite[];
}

interface UpdatePlannedEntryInput extends PlannedEntryFieldsInput {
  userId: string;
  entryId: string;
}

interface RemovePlannedEntryInput {
  userId: string;
  entryId: string;
  title: string;
}

export type PlanEntryWrite =
  | { id: string; create: true; rank: number; manualMinutesPerPage: number | null }
  | { id: string; create: false; rank?: number; manualMinutesPerPage?: number | null };

interface WritePlanEntriesInput {
  userId: string;
  writes: readonly PlanEntryWrite[];
}

interface StartPlannedEntryInput {
  userId: string;
  entry: PlannedEntry;
  authorChips: AuthorChip[];
  pageCount: number;
  currentPage: number;
}

// The fields only a planned entry carries; the conversion to a book entry
// deletes them (the rules allowlist the remaining keys).
const PLANNED_ONLY_FIELDS = [
  'title', 'authors', 'pageCount', 'isbn', 'coverUrl', 'publisher', 'publishedDate',
  'subjects', 'fiction', 'language', 'workId', 'editionId', 'matchMethod',
] as const;

function planEntryBatches(userId: string, writes: readonly PlanEntryWrite[]): ReturnType<typeof writeBatch>[] {
  return chunkPlanWrites(writes).map((chunk) => {
    const batch = writeBatch(db);
    for (const write of chunk) {
      const ref = doc(db, 'users', userId, 'readingPlanEntries', write.id);
      if (write.create) {
        batch.set(ref, {
          kind: 'book',
          rank: write.rank,
          manualMinutesPerPage: write.manualMinutesPerPage,
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });
      } else {
        batch.update(ref, {
          ...(write.rank === undefined ? {} : { rank: write.rank }),
          ...(write.manualMinutesPerPage === undefined ? {} : { manualMinutesPerPage: write.manualMinutesPerPage }),
          updatedAt: Timestamp.now(),
        });
      }
    }
    return batch;
  });
}

async function commitAll(batches: ReturnType<typeof writeBatch>[]): Promise<void> {
  await Promise.all(batches.map((batch) => batch.commit()));
}

function plannedEntryFields({ title, authors, pageCount, isbn, metadata, catalogLink }: PlannedEntryFieldsInput) {
  return {
    title,
    authors,
    pageCount,
    isbn,
    ...metadata,
    ...(catalogLink === null ? { workId: null, editionId: null, matchMethod: null } : catalogLink),
  };
}

// Flush-time rejections (offline-queued writes failing on reconnect: rules
// rejections, batch.update on a doc another device deleted) would otherwise
// vanish — the local cache already showed success and callers deliberately
// don't await. Wrap every write so its rejection lands in the global error
// banner, then rethrow so a future awaiting caller still sees it. Only the
// tab that issued a write can observe its rejection: if that tab closes,
// another tab (or the next app start) replays the queued batch with no
// promise attached and the SDK exposes no API for its outcome — the
// multi-tab mutation channel deliberately no-ops callbacks for batches
// that originated elsewhere. Best-effort by design.
function errorCode(error: unknown): string {
  if (error instanceof FirebaseError) return error.code;
  if (error instanceof Error) return error.message;
  return String(error);
}

function reportWriteFailures<Args extends unknown[]>(
  name: string,
  writer: (...args: Args) => string,
  label: (...args: Args) => string,
  method: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return (...args) => invokeReportedWrite(
    () => method(...args),
    (error) => {
      // A queued rejection can arrive after a sign-out or account switch.
      // Never paint one user's title or failure onto another user's screen.
      if (auth.currentUser?.uid === writer(...args)) {
        const code = errorCode(error);
        addError(`Couldn't ${label(...args)} (${code}).`);
        logIssue({
          level: 'error',
          event: 'firestore.write_failed',
          message: `${name} failed`,
          code,
        });
      }
    },
  );
}

Database.updateProfile = reportWriteFailures(
  'updateProfile', ({ userId }) => userId,
  ({ username }) => `update your public profile "${username}"`, Database.updateProfile,
);
Database.addProfileLink = reportWriteFailures(
  'addProfileLink', ({ userId }) => userId,
  ({ username }) => `add a link to your public profile "${username}"`, Database.addProfileLink,
);
Database.enableProfileDiscovery = reportWriteFailures(
  'enableProfileDiscovery', ({ userId }) => userId,
  ({ username }) => `make your public profile "${username}" searchable`, Database.enableProfileDiscovery,
);
Database.disableProfileDiscovery = reportWriteFailures(
  'disableProfileDiscovery', ({ userId }) => userId,
  ({ username }) => `remove your public profile "${username}" from search`, Database.disableProfileDiscovery,
);
Database.deleteProfile = reportWriteFailures(
  'deleteProfile', ({ userId }) => userId,
  ({ username }) => `disable your public profile "${username}"`, Database.deleteProfile,
);
Database.addPageUpdate = reportWriteFailures(
  'addPageUpdate', ({ userId }) => userId,
  ({ title }) => `save the page update for "${title}"`, Database.addPageUpdate,
);
Database.addReading = reportWriteFailures(
  'addReading', ({ userId }) => userId,
  ({ title }) => `save the reading session for "${title}"`, Database.addReading,
);
Database.addBook = reportWriteFailures(
  'addBook', ({ userId }) => userId,
  ({ title }) => `add "${title}"`, Database.addBook,
);
Database.updateBook = reportWriteFailures(
  'updateBook', ({ userId }) => userId,
  ({ title }) => `save changes to "${title}"`, Database.updateBook,
);
Database.deleteBook = reportWriteFailures(
  'deleteBook', (userId) => userId,
  (_userId, _bookId, title) => `delete "${title}"`, Database.deleteBook,
);
Database.updateReadingSession = reportWriteFailures(
  'updateReadingSession', ({ userId }) => userId,
  ({ title }) => `update the reading session for "${title}"`, Database.updateReadingSession,
);
Database.deleteReadingSession = reportWriteFailures(
  'deleteReadingSession', ({ userId }) => userId,
  ({ title }) => `delete the reading session for "${title}"`, Database.deleteReadingSession,
);
Database.recordReadingZone = reportWriteFailures(
  'recordReadingZone', ({ userId }) => userId,
  ({ timeZone }) => `record your reading time zone (${timeZone})`, Database.recordReadingZone,
);
Database.setReadingPlanScenario = reportWriteFailures(
  'setReadingPlanScenario', ({ userId }) => userId,
  (_input: SetReadingPlanScenarioInput) => 'save your reading plan scenario', Database.setReadingPlanScenario,
);
Database.addPlannedEntry = reportWriteFailures(
  'addPlannedEntry', ({ userId }) => userId,
  ({ title }) => `add "${title}" to your plan`, Database.addPlannedEntry,
);
Database.updatePlannedEntry = reportWriteFailures(
  'updatePlannedEntry', ({ userId }) => userId,
  ({ title }) => `save changes to "${title}" in your plan`, Database.updatePlannedEntry,
);
Database.removePlannedEntry = reportWriteFailures(
  'removePlannedEntry', ({ userId }) => userId,
  ({ title }) => `remove "${title}" from your plan`, Database.removePlannedEntry,
);
Database.writePlanEntries = reportWriteFailures(
  'writePlanEntries', ({ userId }) => userId,
  (_input: WritePlanEntriesInput) => 'save your reading plan order', Database.writePlanEntries,
);
Database.startPlannedEntry = reportWriteFailures(
  'startPlannedEntry', ({ userId }) => userId,
  ({ entry }) => `start reading "${entry.title}"`, Database.startPlannedEntry,
);

// The writes that change the published profile's statistics: sessions,
// page progress and books. Each leaves the stale mark before it is queued,
// so a page closed before the acknowledgement still publishes at the next
// launch, and wakes the publisher once the server has it
// (utils/profilePublisher.ts). Not an async wrapper: a write that throws
// before it is queued must still throw synchronously (invokeReportedWrite).
//
// Each also tells the reader's zone list where this device is, as of
// before the write stamps its own time: the session, or the finish date,
// is then read on this zone's clock (utils/readingZones.ts). The write
// itself is queued first, so nothing about the zone can keep it from
// being made.
function refreshesProfile<Args extends unknown[]>(
  writer: (...args: Args) => string,
  method: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return (...args) => {
    const uid = writer(...args);
    const at = Date.now();
    markProfileStale(uid);
    const completion = method(...args);
    zoneLedger.note(uid, at, deviceTimeZone());
    void completion.then(() => profileChangeLanded(uid), () => {});
    return completion;
  };
}

Database.addPageUpdate = refreshesProfile(({ userId }) => userId, Database.addPageUpdate);
Database.addReading = refreshesProfile(({ userId }) => userId, Database.addReading);
Database.addBook = refreshesProfile(({ userId }) => userId, Database.addBook);
Database.updateBook = refreshesProfile(({ userId }) => userId, Database.updateBook);
Database.deleteBook = refreshesProfile((userId) => userId, Database.deleteBook);
Database.updateReadingSession = refreshesProfile(({ userId }) => userId, Database.updateReadingSession);
Database.deleteReadingSession = refreshesProfile(({ userId }) => userId, Database.deleteReadingSession);
Database.startPlannedEntry = refreshesProfile(({ userId }) => userId, Database.startPlannedEntry);

export { Database, db, listenError };
