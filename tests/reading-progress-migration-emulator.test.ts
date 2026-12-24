import './setup.ts';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

// Project-id parity is required because db-audit.ts targets the production
// namespace against the local emulator. setup.ts forces loopback emulators.
const db = getFirestore(initializeApp({ projectId: 'book-tracker-d8f24' }, 'progress-audit-test'));
const auditPath = fileURLToPath(new URL('../db-audit.ts', import.meta.url));
const phantomUid = `phantom-timer-audit-${Date.now()}`;
const phantomUserRef = db.doc(`users/${phantomUid}`);

after(async () => {
  await db.recursiveDelete(phantomUserRef);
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

test('audit traverses books beneath a missing user document and reports progress and timer drift', async () => {
  const bookRef = phantomUserRef.collection('books').doc('legacy');
  const baselineBookRef = phantomUserRef.collection('books').doc('unexplained-baseline');
  const start = '2026-08-25T12:00:00.000Z';
  await bookRef.set({ activeTimer: { start }, currentPage: 20 });
  await baselineBookRef.set({ currentPage: 12, currentPageUpdateId: null });
  await bookRef.collection('updates').doc('phantom-reading').set({
    type: 'reading', toPage: 20, createdAt: Timestamp.fromMillis(1),
  });
  assert.equal((await phantomUserRef.get()).exists, false);

  const auditBefore = runAudit();
  assert.match(auditBefore, new RegExp(`orphan\\.user users/${phantomUid}`));
  assert.match(
    auditBefore,
    new RegExp(`timer-lifecycle\\.missing users/${phantomUid}/timerLifecycle/current`),
  );
  assert.match(
    auditBefore,
    new RegExp(`book\\.missing\\.currentPageUpdateId users/${phantomUid}/books/legacy`),
  );
  assert.match(
    auditBefore,
    new RegExp(
      `book\\.progress-source-null-baseline users/${phantomUid}/books/unexplained-baseline ` +
      '\\[page 12 has no establishing update\\]',
    ),
  );
  assert.match(auditBefore, /^user-documents: 0$/m);
  assert.match(auditBefore, /^user-refs: 1$/m);
  assert.match(auditBefore, /^phantom-users: 1$/m);

  // Resolving timer lifecycle and progress source clears those findings.
  await Promise.all([
    bookRef.update({ activeTimer: { start, operationId: 'op-1' }, currentPageUpdateId: 'phantom-reading' }),
    phantomUserRef.collection('timerLifecycle').doc('current').set({
      version: 1, state: 'local', bookId: 'legacy', operationId: 'op-1', start,
    }),
  ]);
  const auditAfter = runAudit();
  assert.match(auditAfter, new RegExp(`orphan\\.user users/${phantomUid}`));
  assert.doesNotMatch(
    auditAfter,
    new RegExp(`timer-lifecycle\\.missing users/${phantomUid}/timerLifecycle/current`),
  );
  assert.doesNotMatch(
    auditAfter,
    new RegExp(`book\\.missing\\.currentPageUpdateId users/${phantomUid}/books/legacy`),
  );
  assert.match(
    auditAfter,
    new RegExp(
      `book\\.progress-source-null-baseline users/${phantomUid}/books/unexplained-baseline ` +
      '\\[page 12 has no establishing update\\]',
    ),
  );
});
