import { diagnosticSnapshot } from './diagnosticSnapshot.ts';
import { type QueryLabel } from './subscriptionDiagnostics.ts';
import {
  collection,
  collectionGroup,
  query,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { derived, type Readable } from 'svelte/store';
import {
  scanCatalog,
  type CatalogScan,
  type CatalogScanBookDocument,
  type CatalogScanDocument,
  type CatalogScanIndexDocument,
} from '../../../shared/catalogScan.ts';
import { cachedReadable } from '../stores/cached-readable.ts';
import { externalIndexId } from '../utils/adminCatalog.ts';
import { db, listenError } from './db.ts';
import { snapshotDecoder } from './snapshotDecode.ts';

// The operator's live view of the catalog: one listener per catalog
// collection plus every account's books and every account document, and
// the shared scan (shared/catalogScan.ts) derived from them. The rules grant
// these reads to the operator's UID alone (isOperator in firestore.rules).
// Admin pages own these listeners. Retained snapshots and the persistent
// cache render previous results promptly, but synchronization can reread
// query results after reconnects or server resets.

function documents(source: Query, label: string, diagnosticLabel: QueryLabel): Readable<CatalogScanDocument[] | undefined> {
  return cachedReadable<CatalogScanDocument[] | undefined>(undefined, (set) => {
    const decode = snapshotDecoder((document: QueryDocumentSnapshot<DocumentData>): CatalogScanDocument => ({
      id: document.id,
      data: document.data(),
    }));
    return diagnosticSnapshot(diagnosticLabel, source, (snapshot) => {
      const next = decode(snapshot);
      if (next !== null) set(next);
    }, listenError(label));
  });
}

const authors = documents(query(collection(db, 'catalogAuthors')), 'load the catalog authors for curation', 'admin-authors');
const works = documents(query(collection(db, 'works')), 'load the works for curation', 'admin-works');
const editions = documents(query(collection(db, 'editions')), 'load the editions for curation', 'admin-editions');
const isbnIndex = documents(query(collection(db, 'isbnIndex')), 'load the ISBN index for curation', 'admin-isbn');

// The index id is a SHA-256 the browser can only compute asynchronously, so
// the snapshot is published once every row's expected id is known; a newer
// snapshot arriving meanwhile wins. Unchanged rows reuse their cached hash
// via snapshotDecoder so single-row edits never re-hash the whole index.
const externalIdIndex: Readable<CatalogScanIndexDocument[] | undefined> =
  cachedReadable<CatalogScanIndexDocument[] | undefined>(undefined, (set) => {
    let latest = 0;
    const decode = snapshotDecoder(
      (document: QueryDocumentSnapshot<DocumentData>): Promise<CatalogScanIndexDocument> => {
        const data = document.data();
        const expected = typeof data.provider === 'string' && typeof data.externalId === 'string'
          ? externalIndexId(data.provider, data.externalId)
          : Promise.resolve('');
        return expected.then((expectedId) => ({ id: document.id, data, expectedId }));
      },
    );
    return diagnosticSnapshot('admin-external', query(collection(db, 'externalIdIndex')), (snapshot) => {
      const pending = decode(snapshot);
      if (pending === null) return;
      latest += 1;
      const sequence = latest;
      void Promise.all(pending).then((rows) => {
        if (sequence === latest) set(rows);
      });
    }, listenError('load the external ID index for curation'));
  });

// Books live only under users/{uid}/books; any other path is a schema
// violation worth a crash, not a row.
const books: Readable<CatalogScanBookDocument[] | undefined> =
  cachedReadable<CatalogScanBookDocument[] | undefined>(undefined, (set) => {
    const decode = snapshotDecoder((document: QueryDocumentSnapshot<DocumentData>): CatalogScanBookDocument => {
      const path = document.ref.path.split('/');
      if (path.length !== 4 || path[0] !== 'users' || path[2] !== 'books') {
        throw new Error(`Unexpected book collection-group path ${document.ref.path}.`);
      }
      return { uid: path[1], bookId: document.id, data: document.data() };
    });
    return diagnosticSnapshot('admin-books', query(collectionGroup(db, 'books')), (snapshot) => {
      const next = decode(snapshot);
      if (next !== null) set(next);
    }, listenError('load every reader\'s books for curation'));
  });

const users = documents(query(collection(db, 'users')), 'load the account list for curation', 'admin-users');

// Accounts that exist without a tombstone (SEC-006 soft delete); a book
// owned by any other uid is orphaned data.
const liveUserIds: Readable<ReadonlySet<string> | undefined> = derived(users, ($users) =>
  $users === undefined ? undefined : new Set($users
    .filter((document) => document.data.deletedAt === undefined)
    .map((document) => document.id)));

// Every account's sign-in email, tombstoned ones included, so a record's
// creator reads as a person rather than a uid.
export const adminAccountEmails: Readable<ReadonlyMap<string, string> | undefined> = derived(users, ($users) =>
  $users === undefined ? undefined : new Map($users.map((document) =>
    [document.id, typeof document.data.email === 'string' ? document.data.email : ''])));

// What has arrived so far, for the console's loading line: a fresh device
// fills the persistent cache from seven listeners, and the operator should
// see which are still on their way rather than a bare spinner.
export interface CatalogSourceProgress {
  label: string;
  // null until the source's first snapshot arrives.
  count: number | null;
}

export const adminCatalogProgress: Readable<CatalogSourceProgress[]> = derived(
  [authors, works, editions, isbnIndex, externalIdIndex, books, liveUserIds],
  ([$authors, $works, $editions, $isbnIndex, $externalIdIndex, $books, $liveUserIds]) => [
    { label: 'authors', count: $authors?.length ?? null },
    { label: 'works', count: $works?.length ?? null },
    { label: 'editions', count: $editions?.length ?? null },
    { label: 'ISBN index', count: $isbnIndex?.length ?? null },
    { label: 'external IDs', count: $externalIdIndex?.length ?? null },
    { label: 'books', count: $books?.length ?? null },
    { label: 'accounts', count: $liveUserIds?.size ?? null },
  ],
);

// undefined until every source has delivered its first snapshot. Firestore
// delivers each listener callback in its own macrotask, so coalesce bursts
// across the seven listeners (such as initial hydration or multi-collection
// admin transactions) within one 16 ms frame into a single scanCatalog pass.
export const adminCatalogScan: Readable<CatalogScan | undefined> = derived(
  [authors, works, editions, isbnIndex, externalIdIndex, books, liveUserIds],
  ([$authors, $works, $editions, $isbnIndex, $externalIdIndex, $books, $liveUserIds], set: (value: CatalogScan | undefined) => void) => {
    if (
      $authors === undefined || $works === undefined || $editions === undefined ||
      $isbnIndex === undefined || $externalIdIndex === undefined || $books === undefined ||
      $liveUserIds === undefined
    ) {
      set(undefined);
      return;
    }
    const timer = setTimeout(() => {
      set(scanCatalog({
        authors: $authors,
        works: $works,
        editions: $editions,
        isbnIndex: $isbnIndex,
        externalIdIndex: $externalIdIndex,
        books: $books,
        liveUserIds: $liveUserIds,
      }));
    }, 16);
    return () => {
      clearTimeout(timer);
    };
  },
  undefined as CatalogScan | undefined,
);
