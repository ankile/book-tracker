import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { expect, type Page } from '@playwright/test';

export const E2E_PROJECT_ID = 'book-tracker-d8f24';
export const E2E_PASSWORD = 'valid-test-password';

export function requireLocalEmulators(label = 'Browser tests'): void {
  for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_AUTH_EMULATOR_HOST]) {
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host ?? '')) {
      throw new Error(`${label} require the local Auth and Firestore emulators.`);
    }
  }
}

export async function loginAs(
  page: Page,
  email: string,
  options: { password?: string; waitForNav?: boolean } = {},
): Promise<void> {
  const { password = E2E_PASSWORD, waitForNav = true } = options;
  await page.goto('/');
  await page.getByLabel('Email address', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  if (waitForNav) {
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
  }
}

export interface TimerBrowserFixtureOptions {
  prefix: string;
  authorName: string;
  bookTitle: string;
  provider?: 'none' | 'toggl';
  timerWriteVersion?: number;
}

export async function createTimerBrowserFixture({
  prefix,
  authorName,
  bookTitle,
  provider = 'none',
  timerWriteVersion,
}: TimerBrowserFixtureOptions) {
  requireLocalEmulators();
  const uid = `${prefix}-${randomUUID()}`;
  const email = `${uid}@example.test`;
  const password = 'local-browser-test-password';
  const app = initializeApp({ projectId: E2E_PROJECT_ID }, uid);
  const db = getFirestore(app);
  const auth = getAuth(app);
  const user = db.doc(`users/${uid}`);
  const book = user.collection('books').doc('reading');
  const revision = randomUUID();
  const connection =
    provider === 'none'
      ? { provider, revision }
      : { provider, revision, accountId: '1', workspaceId: 123, projectId: 456 };
  await auth.createUser({ uid, email, password, emailVerified: true });
  await user.set({ uid, email, timeTracking: connection });
  await db.doc('configuration/timeTracking').set(
    timerWriteVersion === undefined
      ? { threeggleEnabled: false }
      : { threeggleEnabled: false, timerWriteVersion },
  );
  await user
    .collection('timerLifecycle')
    .doc('current')
    .set({ version: 1, state: 'idle', cleared: null });
  if (provider === 'toggl') {
    await getFirestore(app, 'secrets')
      .doc(`timeTrackingTokens/${uid}/revisions/${revision}`)
      .set({ apiToken: 'emulator-token' });
  }
  const author = db.doc(`catalogAuthors/${uid}`);
  await author.set({
    canonicalName: authorName,
    alternateNames: [],
    nameKeys: [authorName.toLowerCase()],
    sortName: authorName,
    kind: 'entity',
    status: 'active',
    mergedFrom: [],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  await book.set({
    owner: user,
    authorIds: [uid],
    title: bookTitle,
    activeTimer: null,
    currentPage: 10,
    currentPageUpdateId: null,
    pageCount: 100,
    finished: false,
    pagesRead: 10,
    timeRead: 20,
    isbn: '',
    coverUrl: '',
    publisher: '',
    publishedDate: '',
    subjects: [],
    fiction: null,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  return {
    uid,
    email,
    password,
    db,
    user,
    book,
    cleanup: async () => {
      await db.recursiveDelete(user);
      if (provider === 'toggl') {
        await getFirestore(app, 'secrets').recursiveDelete(
          getFirestore(app, 'secrets').doc(`timeTrackingTokens/${uid}`),
        );
      }
      await author.delete();
      await auth.deleteUser(uid);
      await db.doc('configuration/timeTracking').delete();
      await deleteApp(app);
    },
  };
}
