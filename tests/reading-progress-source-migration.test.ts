import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { auditReadingProgressSource } from '../reading-progress-source-migration.ts';

const update = (id: string, toPage: number, millis: number, type: 'reading' | 'update' = 'reading') => ({
  id,
  data: { type, toPage, createdAt: Timestamp.fromMillis(millis) },
});

test('progress audit distinguishes an unread baseline from unexplained nonzero progress', () => {
  assert.deepEqual(
    auditReadingProgressSource(
      { currentPage: 12, currentPageUpdateId: null },
      [update('other', 11, 1)],
    ),
    [{
      cls: 'book.progress-source-null-baseline',
      detail: 'page 12 has no establishing update',
    }],
  );
  assert.deepEqual(
    auditReadingProgressSource({ currentPage: 0, currentPageUpdateId: null }, []),
    [],
  );
  assert.deepEqual(
    auditReadingProgressSource(
      { currentPage: 12, currentPageUpdateId: null },
      [update('reading', 12, 1)],
    ),
    [{ cls: 'book.progress-source-unclaimed', detail: 'reading' }],
  );
  assert.deepEqual(
    auditReadingProgressSource(
      { currentPage: 12, currentPageUpdateId: 'missing' },
      [update('reading', 12, 1)],
    ),
    [{ cls: 'book.progress-source-missing', detail: 'missing' }],
  );
  assert.deepEqual(
    auditReadingProgressSource(
      { currentPage: 12, currentPageUpdateId: 'reading' },
      [update('reading', 11, 1)],
    ),
    [{ cls: 'book.progress-source-page-mismatch', detail: 'reading:11 != 12' }],
  );
});
