// Reading days follow the reader's zones, not the device that publishes:
// a browser on one side of the date line publishes the history of a reader
// who read it on the other, through the Auth and Firestore emulators.
// Before, every device bucketed the whole history on its own clock, and
// the published days moved with whichever device opened /me last.
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = 'book-tracker-d8f24';
const PASSWORD = 'valid-test-password';
// Twenty-five hours apart: no instant falls on the same date in both.
const HOME = 'Pacific/Pago_Pago';
const BROWSER = 'Pacific/Kiritimati';
// 09:00 on 10 June at home; 10:00 on 11 June where the browser is.
const READ_AT_HOME = new Date('2026-06-10T20:00:00Z');

test.use({ timezoneId: BROWSER });

function requireLocalEmulators(): void {
  for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_AUTH_EMULATOR_HOST]) {
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host ?? '')) {
      throw new Error('Reading zone browser tests require the local Auth and Firestore emulators.');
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

async function logSession(page: Page, title: string, minutes: string, toPage: string): Promise<void> {
  await page.getByRole('button', { name: `Add a reading session for ${title}`, exact: true }).first().click();
  await page.getByRole('spinbutton', { name: 'Minutes read', exact: true }).fill(minutes);
  await page.getByRole('spinbutton', { name: 'Current page', exact: true }).fill(toPage);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
}

// The reading day of an instant in a zone: the date three hours earlier.
function readingDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(at.getTime() - 3 * 60 * 60 * 1000));
}

interface PublishedDay {
  day: string;
  pagesRead: number;
  timeRead: number;
  sessions: number;
}

interface StoredZone {
  since: Timestamp;
  timeZone: string;
}

async function seedReader(db: Firestore, uid: string, email: string, username: string, title: string) {
  const user = db.doc(`users/${uid}`);
  const book = user.collection('books').doc('reading');
  const now = Timestamp.now();
  const read = Timestamp.fromDate(READ_AT_HOME);
  await Promise.all([
    user.set({ uid, email }),
    db.doc(`catalogAuthors/${uid}`).set({
      canonicalName: 'Zone Author', alternateNames: [], nameKeys: ['zone author'],
      sortName: 'Zone Author', kind: 'entity', status: 'active', mergedFrom: [],
      createdAt: now, updatedAt: now,
    }),
    book.set({
      owner: user, authorIds: [uid], title, activeTimer: null,
      currentPage: 10, currentPageUpdateId: null, pageCount: 100, finished: false,
      pagesRead: 10, timeRead: 20, isbn: '', coverUrl: '', publisher: '', publishedDate: '',
      subjects: [], fiction: null, createdAt: read, updatedAt: read,
    }),
    book.collection('updates').doc('at-home').set({
      owner: user, book, type: 'reading', fromPage: 0, toPage: 10, pagesRead: 10, timeRead: 20,
      createdAt: read, updatedAt: read,
    }),
    db.doc(`profiles/${username}`).set({
      uid, public: false, givenName: '', familyName: '', links: [],
      stats: {
        totalBooks: 0, finishedBooks: 0, readingBooks: 0, totalTimeReadHours: 0,
        totalPagesRead: 0, booksPerYear: 0, avgTimePerBook: 0, authors: 0,
      },
      records: null, years: [], days: [], updatedAt: now,
    }),
    db.doc(`profileOwners/${uid}`).set({ username }),
  ]);
  return { book, profile: db.doc(`profiles/${username}`), zones: user.collection('settings').doc('readingZones') };
}

test('history keeps the day it was read on at home, and a session logged abroad adds the new zone', async ({ page }) => {
  requireLocalEmulators();
  const suffix = randomUUID();
  const uid = `reading-zones-${suffix}`;
  const email = `${uid}@example.test`;
  const title = 'Book read in two zones';
  const app = initializeApp({ projectId: PROJECT_ID }, uid);
  const auth = getAuth(app);
  const db = getFirestore(app);

  try {
    await auth.createUser({ uid, email, password: PASSWORD, emailVerified: true });
    const { book, profile, zones } = await seedReader(db, uid, email, `zones-${suffix.slice(0, 8)}`, title);
    const home: StoredZone = { since: Timestamp.fromMillis(0), timeZone: HOME };
    await zones.set({ zones: [home] });

    await login(page, email);
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(BROWSER);
    await logSession(page, title, '45', '40');

    const publishedDays = async () => (await profile.get()).get('days') as PublishedDay[];
    await expect.poll(async () => (await publishedDays()).length, { timeout: 30_000 }).toBe(2);

    // One entry was appended, in effect before the session it came with.
    const list = (await zones.get()).get('zones') as StoredZone[];
    expect(list).toHaveLength(2);
    expect(list[0].timeZone).toBe(HOME);
    expect(list[0].since.toMillis()).toBe(0);
    expect(list[1].timeZone).toBe(BROWSER);
    const abroad = (await book.collection('updates').where('toPage', '==', 40).get()).docs[0];
    const loggedAt = (abroad.get('createdAt') as Timestamp).toDate();
    expect(list[1].since.toMillis()).toBeLessThanOrEqual(loggedAt.getTime());
    expect(list[1].since.toMillis()).toBeGreaterThan(loggedAt.getTime() - 60_000);

    // The old session stays on the day it was at home: this browser's own
    // clock calls that instant 11 June. The new one is on the browser's day.
    const days = await publishedDays();
    expect(readingDay(READ_AT_HOME, BROWSER)).toBe('2026-06-11');
    expect(days[0]).toEqual({ day: '2026-06-10', pagesRead: 10, timeRead: 20, sessions: 1 });
    expect(days[1]).toEqual({ day: readingDay(loggedAt, BROWSER), pagesRead: 30, timeRead: 45, sessions: 1 });
    expect(readingDay(loggedAt, HOME)).not.toBe(days[1].day);

    // A second session in the same zone adds no entry. (The two may fall
    // either side of 03:00 there, on two days.)
    await logSession(page, title, '15', '50');
    await expect.poll(async () => (
      (await publishedDays()).slice(1).reduce((total, day) => total + day.sessions, 0)
    ), { timeout: 30_000 }).toBe(2);
    expect((await zones.get()).get('zones')).toHaveLength(2);

    // The operator corrects the list (the app itself only appends): the
    // reader was never at home. No session is written, and the published
    // days follow, from the page that is open.
    await zones.set({ zones: [{ since: Timestamp.fromMillis(0), timeZone: BROWSER }] });
    await expect.poll(async () => (await publishedDays())[0].day, { timeout: 30_000 }).toBe('2026-06-11');
    expect(new URL(page.url()).pathname).toBe('/');
  } finally {
    await auth.deleteUser(uid);
    await deleteApp(app);
  }
});

test('a reader with no zone list gets one from the first session, covering what came before', async ({ page }) => {
  requireLocalEmulators();
  const suffix = randomUUID();
  const uid = `reading-zones-first-${suffix}`;
  const email = `${uid}@example.test`;
  const title = 'Book read in one zone';
  const app = initializeApp({ projectId: PROJECT_ID }, uid);
  const auth = getAuth(app);
  const db = getFirestore(app);

  try {
    await auth.createUser({ uid, email, password: PASSWORD, emailVerified: true });
    const { profile, zones } = await seedReader(db, uid, email, `first-${suffix.slice(0, 8)}`, title);

    await login(page, email);
    await logSession(page, title, '45', '40');

    const publishedDays = async () => (await profile.get()).get('days') as PublishedDay[];
    await expect.poll(async () => (await publishedDays()).length, { timeout: 30_000 }).toBe(2);
    const list = (await zones.get()).get('zones') as StoredZone[];
    expect(list).toHaveLength(1);
    expect(list[0].timeZone).toBe(BROWSER);
    // The only zone known is the one everything is read in, as on a device
    // that never moved.
    expect((await publishedDays())[0]).toEqual({ day: '2026-06-11', pagesRead: 10, timeRead: 20, sessions: 1 });
  } finally {
    await auth.deleteUser(uid);
    await deleteApp(app);
  }
});
