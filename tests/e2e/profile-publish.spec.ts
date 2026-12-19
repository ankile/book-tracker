// The published profile follows the library from the reading list, through
// the Auth and Firestore emulators: a reader who never opens /me logs a
// session, and the public copy gains the day. Before, only /me wrote that
// copy, and a profile sat eight weeks behind its reader.
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, getFirestore } from 'firebase-admin/firestore';
import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = 'book-tracker-d8f24';
const PASSWORD = 'valid-test-password';

function requireLocalEmulators(): void {
  for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_AUTH_EMULATOR_HOST]) {
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host ?? '')) {
      throw new Error('Profile publishing browser tests require the local Auth and Firestore emulators.');
    }
  }
}

async function login(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Email address', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
}

interface PublishedDay {
  day: string;
  pagesRead: number;
  timeRead: number;
  sessions: number;
}

test('a session logged on the reading list reaches the published profile without a visit to /me', async ({ page }) => {
  requireLocalEmulators();
  const suffix = randomUUID();
  const uid = `profile-publish-${suffix}`;
  const email = `${uid}@example.test`;
  const username = `reader-${suffix.slice(0, 8)}`;
  const app = initializeApp({ projectId: PROJECT_ID }, uid);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const user = db.doc(`users/${uid}`);
  const book = user.collection('books').doc('reading');
  const profile = db.doc(`profiles/${username}`);
  const now = Timestamp.now();
  // Eight weeks ago: the last day the published copy knows about.
  const before = new Date(Date.now() - 56 * 24 * 60 * 60 * 1000);
  before.setHours(12, 0, 0, 0);
  const published: PublishedDay = {
    day: `${before.getFullYear()}-${String(before.getMonth() + 1).padStart(2, '0')}-${String(before.getDate()).padStart(2, '0')}`,
    pagesRead: 10,
    timeRead: 20,
    sessions: 1,
  };

  try {
    await auth.createUser({ uid, email, password: PASSWORD, emailVerified: true });
    await Promise.all([
      user.set({ uid, email }),
      db.doc(`catalogAuthors/${uid}`).set({
        canonicalName: 'Publish Author', alternateNames: [], nameKeys: ['publish author'],
        sortName: 'Publish Author', kind: 'entity', status: 'active', mergedFrom: [],
        createdAt: now, updatedAt: now,
      }),
      book.set({
        owner: user, authorIds: [uid], title: 'Published reading book', activeTimer: null,
        currentPage: 10, currentPageUpdateId: null, pageCount: 100, finished: false,
        pagesRead: 10, timeRead: 20, isbn: '', coverUrl: '', publisher: '', publishedDate: '',
        subjects: [], fiction: null, createdAt: now, updatedAt: now,
      }),
      book.collection('updates').doc('before').set({
        owner: user, book, type: 'reading', fromPage: 0, toPage: 10, pagesRead: 10, timeRead: 20,
        createdAt: Timestamp.fromDate(before), updatedAt: Timestamp.fromDate(before),
      }),
      // The copy as an old visit to /me left it: private, with names and a
      // link the publisher must leave alone.
      profile.set({
        uid, public: false, givenName: 'Ada', familyName: 'Reader',
        links: [{ type: 'homepage', value: 'example.test' }],
        stats: {
          totalBooks: 1, finishedBooks: 0, readingBooks: 1, totalTimeReadHours: 0,
          totalPagesRead: 10, booksPerYear: 0, avgTimePerBook: 0, authors: 1,
        },
        records: null,
        years: [],
        days: [published],
        updatedAt: Timestamp.fromDate(before),
      }),
      db.doc(`profileOwners/${uid}`).set({ username }),
    ]);

    await login(page, email);
    await page.getByRole('button', { name: 'Add a reading session for Published reading book', exact: true }).first().click();
    await page.getByRole('spinbutton', { name: 'Minutes read', exact: true }).fill('45');
    await page.getByRole('spinbutton', { name: 'Current page', exact: true }).fill('40');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    // The page never leaves the reading list.
    await expect.poll(async () => ((await profile.get()).get('days') as PublishedDay[]).length, { timeout: 30_000 }).toBe(2);
    expect(new URL(page.url()).pathname).toBe('/');

    const landed = await profile.get();
    const after = landed.data()!;
    const days = after.days as PublishedDay[];
    expect(days[0]).toEqual(published);
    expect(days[1]).toMatchObject({ pagesRead: 30, timeRead: 45, sessions: 1 });
    expect(days[1].day > published.day).toBe(true);
    expect(after.stats.totalPagesRead).toBe(40);
    expect(after.records.superlatives.biggestDay).toEqual({ day: days[1].day, pages: 30 });
    expect((after.updatedAt as Timestamp).toMillis()).toBeGreaterThan(before.getTime());
    // Statistics only: who the reader is and what is public are untouched.
    expect(after.public).toBe(false);
    expect([after.givenName, after.familyName]).toEqual(['Ada', 'Reader']);
    expect(after.links).toEqual([{ type: 'homepage', value: 'example.test' }]);
    // That write was the last: the pass watches on for a while, sees its
    // own echo and writes nothing more, then takes the mark away.
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), `profileStale:${uid}`), { timeout: 30_000 }).toBeNull();
    expect((await profile.get()).updateTime?.isEqual(landed.updateTime!)).toBe(true);
    // Nor does the next launch write, the same day with no mark.
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
    await page.waitForTimeout(7_000);
    expect((await profile.get()).updateTime?.isEqual(landed.updateTime!)).toBe(true);
  } finally {
    await auth.deleteUser(uid);
    await deleteApp(app);
  }
});

test('the first launch of a reading day publishes, and a later one only for a mark left behind', async ({ page }) => {
  requireLocalEmulators();
  const suffix = randomUUID();
  const uid = `profile-resume-${suffix}`;
  const email = `${uid}@example.test`;
  const username = `resume-${suffix.slice(0, 8)}`;
  const app = initializeApp({ projectId: PROJECT_ID }, uid);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const user = db.doc(`users/${uid}`);
  const book = user.collection('books').doc('reading');
  const profile = db.doc(`profiles/${username}`);
  const now = Timestamp.now();

  try {
    await auth.createUser({ uid, email, password: PASSWORD, emailVerified: true });
    await Promise.all([
      user.set({ uid, email }),
      db.doc(`catalogAuthors/${uid}`).set({
        canonicalName: 'Resume Author', alternateNames: [], nameKeys: ['resume author'],
        sortName: 'Resume Author', kind: 'entity', status: 'active', mergedFrom: [],
        createdAt: now, updatedAt: now,
      }),
      book.set({
        owner: user, authorIds: [uid], title: 'Resumed reading book', activeTimer: null,
        currentPage: 25, currentPageUpdateId: null, pageCount: 100, finished: false,
        pagesRead: 25, timeRead: 30, isbn: '', coverUrl: '', publisher: '', publishedDate: '',
        subjects: [], fiction: null, createdAt: now, updatedAt: now,
      }),
      // Logged on another device, or on a page that closed too soon.
      book.collection('updates').doc('unpublished').set({
        owner: user, book, type: 'reading', fromPage: 0, toPage: 25, pagesRead: 25, timeRead: 30,
        createdAt: now, updatedAt: now,
      }),
      profile.set({
        uid, public: false, givenName: '', familyName: '', links: [],
        stats: {
          totalBooks: 0, finishedBooks: 0, readingBooks: 0, totalTimeReadHours: 0,
          totalPagesRead: 0, booksPerYear: 0, avgTimePerBook: 0, authors: 0,
        },
        records: null, years: [], days: [], updatedAt: now,
      }),
      db.doc(`profileOwners/${uid}`).set({ username }),
    ]);

    // Nothing on this device changed the library, but it is the day's
    // first launch: the copy is brought in step.
    await login(page, email);
    const publishedDays = async () => (await profile.get()).get('days') as PublishedDay[];
    await expect.poll(async () => (await publishedDays()).length, { timeout: 30_000 }).toBe(1);
    expect((await publishedDays())[0]).toMatchObject({ pagesRead: 25, timeRead: 30, sessions: 1 });
    expect(new URL(page.url()).pathname).toBe('/');
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), `profileStale:${uid}`), { timeout: 30_000 }).toBeNull();

    // The copy falls behind again. A second launch the same day, with no
    // mark, does not load the library to find out.
    await profile.update({ days: [] });
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
    await page.waitForTimeout(7_000);
    expect(await publishedDays()).toEqual([]);

    // A mark left by a page that closed before it published is served.
    await page.evaluate((key) => localStorage.setItem(key, 'left-by-the-last-visit'), `profileStale:${uid}`);
    await page.reload();
    await expect.poll(async () => (await publishedDays()).length, { timeout: 30_000 }).toBe(1);
    expect((await publishedDays())[0]).toMatchObject({ pagesRead: 25, timeRead: 30, sessions: 1 });
    expect(new URL(page.url()).pathname).toBe('/');
  } finally {
    await auth.deleteUser(uid);
    await deleteApp(app);
  }
});
