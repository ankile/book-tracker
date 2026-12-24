import './setup.ts';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import {
  deterministicCatalogId,
  deterministicTitleIndexId,
} from '../cross-user-work-migration.ts';

const app = initializeApp({ projectId: 'book-tracker-d8f24' }, 'catalog-audit-test');
const db = getFirestore(app);
const secretsDb = getFirestore(app, 'secrets');
const suffix = Date.now().toString(36);
const sharingUid = `0catalog-sharing-${suffix}`;
const nonSharingUid = `catalog-nonsharing-${suffix}`;
const auditPath = fileURLToPath(new URL('../db-audit.ts', import.meta.url));
const groupKey = `title:left hand of darkness\0authors:ursula k le guin\0${suffix}`;
const workId = deterministicCatalogId('work', groupKey);
const isbn = '9780441478125';
const editionId = deterministicCatalogId('edition', `${workId}\0${isbn}`);
const projectionId = createHash('sha256').update(`${workId}\0${sharingUid}`).digest('hex');
const staleProjectionId = createHash('sha256').update(`${workId}\0${nonSharingUid}`).digest('hex');
const conflictWorkId = `work-existing-${suffix}`;
const conflictEditionId = `edition-existing-${suffix}`;
const conflictTitleKey = 'different book';
const cycleWorkA = `work-cycle-a-${suffix}`;
const cycleWorkB = `work-cycle-b-${suffix}`;
const corruptExternalIndexId = `bad-external-index-${suffix}`;
const leGuinAuthorId = deterministicCatalogId('author', `ursula k le guin ${suffix}`);
const catalogTesterAuthorId = deterministicCatalogId('author', `catalog tester ${suffix}`);

after(async () => {
  await Promise.all([
    db.recursiveDelete(db.doc(`users/${sharingUid}`)),
    db.recursiveDelete(db.doc(`users/${nonSharingUid}`)),
    db.doc(`works/${workId}`).delete(),
    db.doc(`editions/${editionId}`).delete(),
    db.doc(`isbnIndex/${isbn}`).delete(),
    db.doc(`workTitleIndex/${deterministicTitleIndexId(workId, 'left hand of darkness')}`).delete(),
    db.doc(`sharedWorkOwners/${projectionId}`).delete(),
    db.doc(`sharedWorkOwners/${staleProjectionId}`).delete(),
    db.doc(`works/${conflictWorkId}`).delete(),
    db.doc(`editions/${conflictEditionId}`).delete(),
    db.doc(`workTitleIndex/${deterministicTitleIndexId(conflictWorkId, conflictTitleKey)}`).delete(),
    db.doc(`works/${cycleWorkA}`).delete(),
    db.doc(`works/${cycleWorkB}`).delete(),
    db.doc(`externalIdIndex/${corruptExternalIndexId}`).delete(),
    db.doc(`catalogAuthors/${leGuinAuthorId}`).delete(),
    db.doc(`catalogAuthors/${catalogTesterAuthorId}`).delete(),
    secretsDb.doc(`togglTokens/${nonSharingUid}`).delete(),
  ]);
});

function runAudit(): string {
  const result = spawnSync(process.execPath, [auditPath], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function validWork(title: string, titleKey: string, authorIds: string[], now: Timestamp) {
  return {
    canonicalTitle: title,
    alternateTitles: [],
    titleKeys: [titleKey],
    authorIds,
    coverUrl: '',
    subjects: [],
    fiction: null,
    language: 'en',
    createdBy: sharingUid,
    status: 'active',
    mergedFrom: [],
    createdAt: now,
    updatedAt: now,
  };
}

test('db-audit passes clean catalog state and reports catalog, projection, update, and toggl corruption', async () => {
  const now = Timestamp.now();
  const sharingUser = db.doc(`users/${sharingUid}`);
  const nonSharingUser = db.doc(`users/${nonSharingUid}`);
  const sharedBook = sharingUser.collection('books').doc('shared-copy');
  const unsharedBook = nonSharingUser.collection('books').doc('unshared-copy');

  await Promise.all([
    sharingUser.set({ uid: sharingUid, email: `${sharingUid}@example.test` }),
    nonSharingUser.set({ uid: nonSharingUid, email: `${nonSharingUid}@example.test` }),
    nonSharingUser.collection('settings').doc('bookSharing').set({
      enabled: false, timeZone: 'UTC', createdAt: now, updatedAt: now,
    }),
    db.doc(`catalogAuthors/${leGuinAuthorId}`).set({
      canonicalName: 'Ursula K. Le Guin', alternateNames: [], nameKeys: ['ursula k le guin'],
      sortName: 'Le Guin', kind: 'person', status: 'active', mergedFrom: [],
      createdBy: sharingUid, createdAt: now, updatedAt: now,
    }),
    db.doc(`works/${workId}`).set(validWork('Left Hand of Darkness', 'left hand of darkness', [leGuinAuthorId], now)),
    db.doc(`workTitleIndex/${deterministicTitleIndexId(workId, 'left hand of darkness')}`).set({
      workId, title: 'Left Hand of Darkness', titleKey: 'left hand of darkness', status: 'active',
    }),
    db.doc(`editions/${editionId}`).set({
      workId, isbn13: isbn, title: 'Left Hand of Darkness', publisher: '', publishedDate: '',
      language: 'en', translatorNames: [], format: 'full', suggestedPageCount: 304, coverUrl: '',
      externalIds: {}, createdBy: sharingUid, status: 'active', mergedFrom: [],
      createdAt: now, updatedAt: now,
    }),
    db.doc(`isbnIndex/${isbn}`).set({ workId, editionId }),
    db.doc(`sharedWorkOwners/${projectionId}`).set({ workId, uid: sharingUid, updatedAt: now }),
    db.doc(`works/${conflictWorkId}`).set(validWork('Different Book', conflictTitleKey, [leGuinAuthorId], now)),
    db.doc(`workTitleIndex/${deterministicTitleIndexId(conflictWorkId, conflictTitleKey)}`).set({
      workId: conflictWorkId, title: 'Different Book', titleKey: conflictTitleKey, status: 'active',
    }),
    db.doc(`editions/${conflictEditionId}`).set({
      workId: conflictWorkId, isbn13: null, title: 'Different Book', publisher: '', publishedDate: '',
      language: 'en', translatorNames: [], format: 'full', suggestedPageCount: 200, coverUrl: '',
      externalIds: {}, createdBy: sharingUid, status: 'active', mergedFrom: [],
      createdAt: now, updatedAt: now,
    }),
    sharedBook.set({
      owner: sharingUser, authorIds: [leGuinAuthorId], title: 'Left Hand of Darkness',
      activeTimer: null, currentPage: 10, currentPageUpdateId: null, pageCount: 304,
      finished: false, finishedAt: null, lastReadAt: null, pagesRead: 10, timeRead: 20,
      isbn, coverUrl: '', publisher: '', publishedDate: '', subjects: [], fiction: null,
      language: 'en', workId, editionId, matchMethod: 'isbn', linkedAt: now,
      createdAt: now, updatedAt: now,
    }),
    unsharedBook.set({
      owner: nonSharingUser, authorIds: [leGuinAuthorId], title: 'Left Hand of Darkness',
      activeTimer: null, currentPage: 10, currentPageUpdateId: null, pageCount: 304,
      finished: false, finishedAt: null, lastReadAt: null, pagesRead: 10, timeRead: 20,
      isbn, coverUrl: '', publisher: '', publishedDate: '', subjects: [], fiction: null,
      language: 'en', workId, editionId, matchMethod: 'isbn', linkedAt: now,
      createdAt: now, updatedAt: now,
    }),
  ]);

  const cleanAudit = runAudit();
  assert.doesNotMatch(cleanAudit, /^catalog\./m);
  assert.doesNotMatch(cleanAudit, /^book-sharing\./m);

  await Promise.all([
    db.doc(`catalogAuthors/${catalogTesterAuthorId}`).set({
      canonicalName: 'Catalog Tester', alternateNames: [], nameKeys: ['catalog tester'],
      sortName: 'Tester', kind: 'person', status: 'active', mergedFrom: [],
      createdAt: now, updatedAt: now,
    }),
    db.doc(`works/${cycleWorkA}`).set({
      ...validWork('Cycle A', 'cycle a', [catalogTesterAuthorId], now),
      subjects: 'not-an-array',
      status: 'merged',
      mergedInto: cycleWorkB,
    }),
    db.doc(`works/${cycleWorkB}`).set({
      ...validWork('Cycle B', 'cycle b', [catalogTesterAuthorId], now),
      status: 'merged',
      mergedInto: cycleWorkA,
    }),
    db.doc(`works/${workId}`).update({ mergedFrom: ['missing-work'] }),
    db.doc(`workTitleIndex/${deterministicTitleIndexId(workId, 'left hand of darkness')}`).delete(),
    db.doc(`editions/${editionId}`).update({ workId: cycleWorkA }),
    db.doc(`isbnIndex/${isbn}`).update({ workId: conflictWorkId }),
    db.doc(`editions/${conflictEditionId}`).update({
      externalIds: { 'open-library': 'OL-CATALOG-TEST' },
      format: 'not-a-format',
    }),
    db.doc(`externalIdIndex/${corruptExternalIndexId}`).set({
      workId: conflictWorkId,
      editionId: `missing-edition-${suffix}`,
      provider: 'open-library',
      externalId: 'OL-DANGLING-TEST',
      unexpected: true,
    }),
    db.doc(`sharedWorkOwners/${projectionId}`).delete(),
    db.doc(`sharedWorkOwners/${staleProjectionId}`).set({
      workId,
      uid: nonSharingUid,
      updatedAt: now,
    }),
    sharedBook.collection('updates').doc('bad-references').set({
      owner: nonSharingUser,
      book: unsharedBook,
      type: 'reading',
      timeRead: 60,
      fromPage: 0,
      toPage: 10,
      pagesRead: 10,
      createdAt: now,
      updatedAt: now,
    }),
    nonSharingUser.update({ toggl: null }),
    secretsDb.doc(`togglTokens/${nonSharingUid}`).set({
      apiToken: 'local-corrupt-shape-fixture',
      workspaceId: 1,
      projectId: 2,
      updatedAt: now,
    }),
  ]);

  const corruptAudit = runAudit();
  assert.match(corruptAudit, /^catalog\.work\.merge-cycle /m);
  assert.match(corruptAudit, new RegExp(`^catalog\\.work\\.bad-subjects works/${cycleWorkA}`, 'm'));
  assert.match(corruptAudit, /^catalog\.work\.merge-not-one-hop /m);
  assert.match(corruptAudit, new RegExp(`^catalog\\.work\\.title-index-count works/${workId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.work\\.merged-from-mismatch works/${workId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.edition\\.work-not-one-hop editions/${editionId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.isbn-index\\.work-mismatch isbnIndex/${isbn}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.edition\\.external-index-mismatch editions/${conflictEditionId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.edition\\.bad-format editions/${conflictEditionId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.external-index\\.bad-shape externalIdIndex/${corruptExternalIndexId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.external-index\\.bad-id externalIdIndex/${corruptExternalIndexId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.external-index\\.edition-missing externalIdIndex/${corruptExternalIndexId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^book-sharing\\.projection-missing sharedWorkOwners/${projectionId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^book-sharing\\.projection-without-consent sharedWorkOwners/${staleProjectionId}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^update\\.owner-mismatch users/${sharingUid}/books/shared-copy/updates/bad-references`, 'm'));
  assert.match(corruptAudit, new RegExp(`^update\\.book-mismatch users/${sharingUid}/books/shared-copy/updates/bad-references`, 'm'));
  assert.match(corruptAudit, new RegExp(`^catalog\\.book\\.isbn-provenance-mismatch users/${nonSharingUid}/books/unshared-copy`, 'm'));
  assert.match(corruptAudit, new RegExp(`^user\\.toggl-status\\.bad-shape users/${nonSharingUid}`, 'm'));
  assert.match(corruptAudit, new RegExp(`^toggl-secret\\.status-missing secrets:togglTokens/${nonSharingUid}`, 'm'));
});
