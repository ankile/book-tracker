import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, getFirestore } from 'firebase-admin/firestore';
import { expect, test, type Page, type Route } from '@playwright/test';

const PROJECT_ID = 'book-tracker-d8f24';
const TEST_PASSWORD = 'valid-test-password';
// Auth restores a persisted session by re-reading the account
// (accounts:lookup); on a weak link that call alone can take Auth's 30 s
// timeout. Holding it here is the slow network.
const ACCOUNT_LOOKUP = '**/identitytoolkit.googleapis.com/v1/accounts:lookup**';

async function seedReader(suffix: string) {
  const adminApp = initializeApp({ projectId: PROJECT_ID }, `slow-launch-${suffix}`);
  const auth = getAuth(adminApp);
  const db = getFirestore(adminApp);
  const uid = `slow-launch-${suffix}`;
  const email = `${uid}@example.test`;
  const title = `Slow Launch Book ${suffix}`;
  const userRef = db.doc(`users/${uid}`);
  await auth.createUser({ uid, email, password: TEST_PASSWORD, emailVerified: true });
  await userRef.set({ uid, email });
  await userRef.collection('books').doc(`book-${suffix}`).set({
    owner: userRef,
    authorIds: [],
    title,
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
    title,
    auth,
    async cleanup() {
      await db.recursiveDelete(userRef);
      await auth.deleteUser(uid).catch(() => undefined);
      await deleteApp(adminApp);
    },
  };
}

async function signIn(page: Page, email: string, title: string) {
  await page.goto('/');
  await page.getByLabel('Email address', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
}

test('a persisted session shows the app layout at once and acts on nobody until Auth answers', async ({ browser }) => {
  const reader = await seedReader(randomUUID());
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signIn(page, reader.email, reader.title);

    // Held until released; unroute would answer the held requests itself.
    const held: Route[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(ACCOUNT_LOOKUP, async (route) => {
      held.push(route);
      await released;
      await route.continue();
    });
    await page.reload();

    const navigation = page.getByRole('navigation', { name: 'Primary navigation' });
    await expect(navigation.getByRole('link', { name: 'Reading', exact: true })).toBeVisible();
    await expect(navigation.getByRole('button', { name: '+ Add book', exact: true })).toBeDisabled();
    await expect(page.getByText('Opening your library…')).toBeAttached();
    await expect(page.getByRole('button', { name: 'Log in', exact: true })).toHaveCount(0);
    await expect(page.getByText(reader.title, { exact: true })).toHaveCount(0);
    await expect(page.getByText('Still connecting…')).toBeVisible({ timeout: 6_000 });
    expect(held.length).toBeGreaterThan(0);

    release();
    await expect(page.getByText(reader.title, { exact: true })).toBeVisible();
    await expect(navigation.getByRole('button', { name: '+ Add book', exact: true })).toBeEnabled();
    await expect(page.getByText('Still connecting…')).toHaveCount(0);

    const marks = await page.evaluate(() => performance.getEntriesByType('mark').map((mark) => mark.name));
    expect(marks).toEqual(expect.arrayContaining([
      'book-tracker:module-start', 'book-tracker:shell', 'book-tracker:auth-first', 'book-tracker:books-first',
    ]));
  } finally {
    await context.close();
    await reader.cleanup();
  }
});

test('a persisted session Auth rejects falls back to sign-in, never to the signed-in app', async ({ browser }) => {
  const reader = await seedReader(randomUUID());
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signIn(page, reader.email, reader.title);

    // Held until released; unroute would answer the held requests itself.
    const held: Route[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(ACCOUNT_LOOKUP, async (route) => {
      held.push(route);
      await released;
      await route.continue();
    });
    await page.reload();
    await expect(page.getByRole('button', { name: '+ Add book', exact: true })).toBeDisabled();
    await expect.poll(() => held.length).toBeGreaterThan(0);

    // The account is gone by the time Auth gets through.
    await reader.auth.deleteUser(reader.uid);
    release();

    await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);
    await expect(page.getByText(reader.title, { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
    await reader.cleanup();
  }
});

test('a cold launch to an admin URL draws the app shell before Auth answers, then gates the console', async ({ browser }) => {
  const reader = await seedReader(randomUUID());
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signIn(page, reader.email, reader.title);

    // Held until released; unroute would answer the held requests itself.
    const held: Route[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(ACCOUNT_LOOKUP, async (route) => {
      held.push(route);
      await released;
      await route.continue();
    });
    await page.goto('/admin');

    // The operator gate no longer runs in a load function, which held back
    // every layout (root included) and left the screen blank.
    const navigation = page.getByRole('navigation', { name: 'Primary navigation' });
    await expect(navigation.getByRole('button', { name: '+ Add book', exact: true })).toBeDisabled();
    await expect(page.getByText('Opening your library…')).toBeAttached();
    await expect.poll(() => held.length).toBeGreaterThan(0);

    release();
    // A reader who is not the operator gets the not-found text, inside the app.
    await expect(page.getByRole('heading', { name: '404', exact: true })).toBeVisible();
    await expect(page.getByText('Not Found', { exact: true })).toBeVisible();
    await expect(navigation.getByRole('button', { name: '+ Add book', exact: true })).toBeEnabled();
  } finally {
    await context.close();
    await reader.cleanup();
  }
});

test('an anonymous public profile loads without Auth, App Check or Firestore', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  // vite dev does not serve the publicweb projection; stand in for it.
  await page.route('**/profiles/slow-launch-ada.json', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      username: 'slow-launch-ada',
      givenName: 'Ada',
      familyName: 'Lovelace',
      links: [],
      stats: {
        totalBooks: 3, finishedBooks: 2, readingBooks: 1, totalTimeReadHours: 12,
        totalPagesRead: 900, booksPerYear: 2, avgTimePerBook: 300, authors: 2,
      },
      records: null,
      years: [],
      days: [],
      updatedAt: '2026-12-01T12:00:00.000Z',
    }),
  }));
  try {
    await page.goto('/profiles/slow-launch-ada');
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    // The emulators' hosts are this run's (emulator-exec.ts picks the ports).
    const emulatorHosts = [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST];
    expect(emulatorHosts.every((host) => /^127\.0\.0\.1:\d+$/.test(host ?? ''))).toBe(true);
    const firebase = requests.filter((url) => (
      /\/src\/lib\/firebase\/(?:auth|db|index)\.ts|\/src\/lib\/components\/AppShell\.svelte|recaptcha|firebaseappcheck/.test(url) ||
      emulatorHosts.some((host) => url.includes(`//${host}/`))
    ));
    expect(firebase).toEqual([]);
  } finally {
    await context.close();
  }
});
