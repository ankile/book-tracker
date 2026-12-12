import { createHash, randomUUID } from "node:crypto";
import { initializeApp, deleteApp, getApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { test, expect, type Page } from "@playwright/test";

// The iPhone shell's bridge (docs/ios-live-activity.md), against a fake
// window.webkit.messageHandlers.bookTracker that records every message.

type Recorded = { v: number; type: string; [key: string]: unknown };

declare global {
  interface Window {
    shellMessages: Recorded[];
    shellRegisteredUid: string | null;
    shellPendingStop?: { timerId: string; atMs: number };
  }
}

async function fixture() {
  if (
    // Loopback only, on whatever ports the run chose (emulator-exec.ts).
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "") ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "")
  )
    throw new Error("Local emulators required.");
  const uid = `shell-browser-${randomUUID()}`,
    email = `${uid}@example.test`,
    password = "local-browser-test-password";
  const app = initializeApp({ projectId: "book-tracker-d8f24" }, uid),
    db = getFirestore(app),
    auth = getAuth(app),
    user = db.doc(`users/${uid}`),
    book = user.collection("books").doc("reading");
  await auth.createUser({ uid, email, password, emailVerified: true });
  await user.set({ uid, email, timeTracking: { provider: "none", revision: randomUUID() } });
  await db
    .doc("configuration/timeTracking")
    .set({ threeggleEnabled: false, timerWriteVersion: 2 });
  await user
    .collection("timerLifecycle")
    .doc("current")
    .set({ version: 1, state: "idle", cleared: null });
  const author = db.doc(`catalogAuthors/${uid}`);
  await author.set({
    canonicalName: "Shell Author",
    alternateNames: [],
    nameKeys: ["shell author"],
    sortName: "Shell Author",
    kind: "entity",
    status: "active",
    mergedFrom: [],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  await book.set({
    owner: user,
    authorIds: [uid],
    title: "Shell reading book",
    activeTimer: null,
    currentPage: 10,
    currentPageUpdateId: null,
    pageCount: 100,
    finished: false,
    pagesRead: 10,
    timeRead: 20,
    isbn: "",
    coverUrl: "",
    publisher: "",
    publishedDate: "",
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
      await author.delete();
      await auth.deleteUser(uid);
      await db.doc("configuration/timeTracking").delete();
      await deleteApp(app);
    },
  };
}

async function logIn(page: Page, f: { email: string; password: string }) {
  await page.goto("/");
  await page.getByLabel("Email address", { exact: true }).fill(f.email);
  await page.getByLabel("Password", { exact: true }).fill(f.password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
}

const messages = (page: Page) => page.evaluate(() => window.shellMessages);
const timerMessages = async (page: Page) =>
  (await messages(page)).filter((message) => message.type === "timer");

// The Firestore cache's primary lease (the SDK's "owner" record). Its
// allowTabSynchronization is false when this page owns the cache outright
// (single-tab manager, src/lib/firebase/cacheOwnership.ts), true under
// multi-tab sync; null until the lease is written.
const tabSynchronization = (page: Page) =>
  page.evaluate(async () => {
    const name = (await indexedDB.databases())
      .map((database) => database.name)
      .find((candidate) => candidate?.startsWith("firestore/") && candidate.endsWith("/main"));
    if (name === undefined) return null;
    const request = <T,>(open: () => IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        const pending = open();
        pending.onsuccess = () => resolve(pending.result);
        pending.onerror = () => reject(pending.error);
      });
    const database = await request(() => indexedDB.open(name));
    const owner = await request<{ allowTabSynchronization: boolean } | undefined>(() =>
      database.transaction("owner").objectStore("owner").get("owner"));
    database.close();
    return owner?.allowTabSynchronization ?? null;
  });

test("the shell mirrors the running timer and a lock-screen Stop opens the form at the tap time", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  let registrations = 0;
  await page.route("**/liveactivity-registerdevice", (route) => {
    registrations += 1;
    return route.abort();
  });
  // Already registered to this account, so no registration happens.
  await page.addInitScript((uid) => {
    window.shellMessages = [];
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          bookTracker: {
            postMessage: (message: unknown) => {
              window.shellMessages.push(message as Recorded);
              if ((message as Recorded).type === "timer") return Promise.resolve({ registeredUid: uid });
              if ((message as Recorded).type !== "hello") return Promise.resolve({});
              return Promise.resolve({
                deviceId: "6f1c2a8e-3b7d-4e0a-9c55-1d2e3f4a5b6c",
                registeredUid: uid,
                environment: "development",
                pendingStop: null,
              });
            },
          },
        },
      },
    });
  }, f.uid);
  try {
    await logIn(page, f);
    const start = page.getByRole("button", {
      name: "Start a reading timer for Shell reading book",
      exact: true,
    });
    await expect(start).toBeEnabled();
    // The shell is one web view over the app's own storage: it owns the cache.
    await expect.poll(() => tabSynchronization(page)).toBe(false);
    await expect
      .poll(async () => (await timerMessages(page)).at(-1))
      .toEqual({ v: 1, type: "timer", uid: f.uid, timer: null });
    expect((await messages(page)).filter((m) => m.type === "hello")).toHaveLength(1);

    await start.click();
    await expect
      .poll(async () => (await timerMessages(page)).at(-1)?.timer ?? null)
      .not.toBeNull();
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).not.toBeNull();
    const timer = (await f.book.get()).get("activeTimer");
    expect((await timerMessages(page)).at(-1)).toEqual({
      v: 1,
      type: "timer",
      uid: f.uid,
      timer: {
        timerId: timer.timerId,
        bookId: "reading",
        title: "Shell reading book",
        currentPage: 10,
        pageCount: 100,
        startedAtMs: Date.parse(timer.start),
      },
    });

    // Backdate the running timer an hour, as if it had run that long.
    const startedAtMs = Date.now() - 3_600_000;
    const backdated = { ...timer, start: new Date(startedAtMs).toISOString(), claimedAt: startedAtMs };
    const batch = f.db.batch();
    batch.update(f.book, { activeTimer: backdated });
    batch.set(f.user.collection("timerLifecycle").doc("current"), {
      version: 2,
      state: "active",
      bookId: "reading",
      timer: backdated,
    });
    await batch.commit();
    await expect
      .poll(async () => (await timerMessages(page)).at(-1)?.timer)
      .toMatchObject({ timerId: timer.timerId, startedAtMs });

    // Tapped Stop 25 minutes in; the page sees it now, an hour in.
    await page.evaluate(
      (detail) =>
        window.dispatchEvent(new CustomEvent("booktracker-native", { detail })),
      { v: 1, type: "stop", timerId: timer.timerId, atMs: startedAtMs + 25 * 60_000 },
    );
    await expect(
      page.getByRole("spinbutton", { name: "Minutes read", exact: true }),
    ).toHaveValue("25");
    await expect
      .poll(async () => (await messages(page)).filter((m) => m.type === "stopHandled"))
      .toEqual([{ v: 1, type: "stopHandled", timerId: timer.timerId }]);
    await expect
      .poll(async () => (await timerMessages(page)).at(-1)?.timer)
      .toBeNull();
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).toBeNull();

    // A stop for a timer no book has is dropped and still acknowledged.
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const unknown = randomUUID();
    await page.evaluate(
      (detail) =>
        window.dispatchEvent(new CustomEvent("booktracker-native", { detail })),
      { v: 1, type: "stop", timerId: unknown, atMs: Date.now() },
    );
    await expect
      .poll(async () => (await messages(page)).filter((m) => m.type === "stopHandled").at(-1))
      .toEqual({ v: 1, type: "stopHandled", timerId: unknown });
    await expect(page.getByRole("spinbutton", { name: "Minutes read", exact: true })).toHaveCount(0);
    expect((await messages(page)).some((m) => m.type === "register")).toBe(false);
    expect(registrations).toBe(0);
  } finally {
    await f.cleanup();
  }
});

test("outside the shell the bridge loads nothing and the timer works as before", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  const nativeModules: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/src/lib/native/bridge.ts") || request.url().includes("liveactivity"))
      nativeModules.push(request.url());
  });
  try {
    await logIn(page, f);
    const start = page.getByRole("button", {
      name: "Start a reading timer for Shell reading book",
      exact: true,
    });
    await expect(start).toBeEnabled();
    // A browser tab keeps multi-tab sync.
    await expect.poll(() => tabSynchronization(page)).toBe(true);
    await start.click();
    const stop = page.getByRole("button", {
      name: "Stop the reading timer for Shell reading book",
      exact: true,
    });
    await expect(stop).toBeVisible();
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).not.toBeNull();
    const timer = (await f.book.get()).get("activeTimer");
    // Nothing listens for shell events: the timer keeps running.
    await page.evaluate(
      (detail) =>
        window.dispatchEvent(new CustomEvent("booktracker-native", { detail })),
      { v: 1, type: "stop", timerId: timer.timerId, atMs: Date.now() },
    );
    await expect(stop).toBeVisible();
    await expect(page.getByRole("spinbutton", { name: "Minutes read", exact: true })).toHaveCount(0);
    await stop.click();
    await expect(
      page.getByRole("spinbutton", { name: "Minutes read", exact: true }),
    ).toHaveValue("1");
    expect(nativeModules).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a Stop pending at page load stops the timer from another page", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  const startedAtMs = Date.now() - 3_600_000;
  const timer = {
    version: 2,
    timerId: randomUUID(),
    operationId: randomUUID(),
    connection: (await f.user.get()).get("timeTracking"),
    state: "local",
    start: new Date(startedAtMs).toISOString(),
    claimedAt: startedAtMs,
    remote: null,
    queueId: null,
    errorCode: null,
  };
  await f.book.update({ activeTimer: timer });
  await f.user
    .collection("timerLifecycle")
    .doc("current")
    .set({ version: 2, state: "active", bookId: f.book.id, timer });
  await page.addInitScript(
    ({ uid, pendingStop }) => {
      window.shellMessages = [];
      Object.defineProperty(window, "webkit", {
        value: {
          messageHandlers: {
            bookTracker: {
              postMessage: (message: unknown) => {
                window.shellMessages.push(message as Recorded);
                if ((message as Recorded).type === "timer") return Promise.resolve({ registeredUid: uid });
                if ((message as Recorded).type !== "hello") return Promise.resolve({});
                return Promise.resolve({
                  deviceId: "6f1c2a8e-3b7d-4e0a-9c55-1d2e3f4a5b6c",
                  registeredUid: uid,
                  environment: "development",
                  pendingStop: window.location.pathname === "/finished" ? pendingStop : null,
                });
              },
            },
          },
        },
      });
    },
    { uid: f.uid, pendingStop: { timerId: timer.timerId, atMs: startedAtMs + 40 * 60_000 } },
  );
  try {
    await logIn(page, f);
    await expect(
      page.getByRole("button", { name: "Stop the reading timer for Shell reading book", exact: true }),
    ).toBeVisible();
    await page.goto("/finished");
    await expect(page).toHaveURL(/\/$/);
    await expect(
      page.getByRole("spinbutton", { name: "Minutes read", exact: true }),
    ).toHaveValue("40");
    await expect
      .poll(async () => (await messages(page)).filter((m) => m.type === "stopHandled"))
      .toEqual([{ v: 1, type: "stopHandled", timerId: timer.timerId }]);
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).toBeNull();
  } finally {
    await f.cleanup();
  }
});

test("a Stop pending at launch stops a timer that started elsewhere while the app was closed", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.addInitScript((uid) => {
    window.shellMessages = [];
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          bookTracker: {
            postMessage: (message: unknown) => {
              window.shellMessages.push(message as Recorded);
              if ((message as Recorded).type === "timer") return Promise.resolve({ registeredUid: uid });
              if ((message as Recorded).type !== "hello") return Promise.resolve({});
              return Promise.resolve({
                deviceId: "6f1c2a8e-3b7d-4e0a-9c55-1d2e3f4a5b6c",
                registeredUid: uid,
                environment: "development",
                pendingStop: window.shellPendingStop ?? null,
              });
            },
          },
        },
      },
    });
  }, f.uid);
  try {
    // The app runs with no timer, so its cache holds an idle claim and a
    // book with no timer. Then it is closed.
    await logIn(page, f);
    await expect(
      page.getByRole("button", { name: "Start a reading timer for Shell reading book", exact: true }),
    ).toBeEnabled();
    await expect
      .poll(async () => (await timerMessages(page)).at(-1))
      .toEqual({ v: 1, type: "timer", uid: f.uid, timer: null });
    await page.goto("about:blank");

    // A timer starts on another device and has run for an hour.
    const startedAtMs = Date.now() - 3_600_000;
    const timer = {
      version: 2,
      timerId: randomUUID(),
      operationId: randomUUID(),
      connection: (await f.user.get()).get("timeTracking"),
      state: "local",
      start: new Date(startedAtMs).toISOString(),
      claimedAt: startedAtMs,
      remote: null,
      queueId: null,
      errorCode: null,
    };
    const batch = f.db.batch();
    batch.update(f.book, { activeTimer: timer });
    batch.set(f.user.collection("timerLifecycle").doc("current"), {
      version: 2, state: "active", bookId: f.book.id, timer,
    });
    await batch.commit();

    // Stop is tapped on the lock screen 40 minutes in and the app opens.
    // The server answers late, so the page first sees only its cache.
    let serverHeldUntil = 0;
    await page.route(/Firestore\/Listen\/channel/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, serverHeldUntil - Date.now())));
      await route.continue();
    });
    await page.addInitScript((pendingStop) => {
      window.shellPendingStop = pendingStop;
    }, { timerId: timer.timerId, atMs: startedAtMs + 40 * 60_000 });
    serverHeldUntil = Date.now() + 2_000;
    await page.goto("/");

    await expect(
      page.getByRole("spinbutton", { name: "Minutes read", exact: true }),
    ).toHaveValue("40");
    await expect
      .poll(async () => (await messages(page)).filter((m) => m.type === "stopHandled"))
      .toEqual([{ v: 1, type: "stopHandled", timerId: timer.timerId }]);
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).toBeNull();
    // The cached "no timer" was never passed on: the shell would have ended
    // the activity of a running timer. The first word is the running timer.
    expect((await timerMessages(page))[0].timer).toMatchObject({ timerId: timer.timerId, startedAtMs });
  } finally {
    await f.cleanup();
  }
});

test("a Stop tapped while the app is in the background waits for the claim confirmed on its return", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.addInitScript((uid) => {
    window.shellMessages = [];
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          bookTracker: {
            postMessage: (message: unknown) => {
              window.shellMessages.push(message as Recorded);
              if ((message as Recorded).type === "timer") return Promise.resolve({ registeredUid: uid });
              if ((message as Recorded).type !== "hello") return Promise.resolve({});
              return Promise.resolve({
                deviceId: "6f1c2a8e-3b7d-4e0a-9c55-1d2e3f4a5b6c",
                registeredUid: uid,
                environment: "development",
                pendingStop: null,
              });
            },
          },
        },
      },
    });
  }, f.uid);
  const handled = async () => (await messages(page)).filter((m) => m.type === "stopHandled");
  try {
    // The app runs with no timer: the server has confirmed an idle claim.
    await logIn(page, f);
    await expect(
      page.getByRole("button", { name: "Start a reading timer for Shell reading book", exact: true }),
    ).toBeEnabled();
    await expect
      .poll(async () => (await timerMessages(page)).at(-1))
      .toEqual({ v: 1, type: "timer", uid: f.uid, timer: null });

    // It goes to the background. A timer starts on another device, and Stop
    // is tapped on the lock screen 40 minutes in. The stop reaches the page
    // before the page has heard of the timer.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const sent = (await timerMessages(page)).length;
    const startedAtMs = Date.now() - 3_600_000;
    const timer = {
      version: 2,
      timerId: randomUUID(),
      operationId: randomUUID(),
      connection: (await f.user.get()).get("timeTracking"),
      state: "local",
      start: new Date(startedAtMs).toISOString(),
      claimedAt: startedAtMs,
      remote: null,
      queueId: null,
      errorCode: null,
    };
    await page.evaluate(
      (detail) =>
        window.dispatchEvent(new CustomEvent("booktracker-native", { detail })),
      { v: 1, type: "stop", timerId: timer.timerId, atMs: startedAtMs + 40 * 60_000 },
    );
    await page.waitForTimeout(500);
    expect(await handled()).toEqual([]);

    // The books catch up while the page is still hidden; the stop waits.
    const batch = f.db.batch();
    batch.update(f.book, { activeTimer: timer });
    batch.set(f.user.collection("timerLifecycle").doc("current"), {
      version: 2, state: "active", bookId: f.book.id, timer,
    });
    await batch.commit();
    await expect(
      page.getByRole("button", { name: "Stop the reading timer for Shell reading book", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(500);
    expect(await handled()).toEqual([]);

    // The app comes to the front. The server answers late, and until it
    // does the page neither speaks for the timer nor acts on the stop.
    const serverHeldUntil = Date.now() + 2_000;
    await page.route(/Firestore\/Listen\/channel/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, serverHeldUntil - Date.now())));
      await route.continue();
    });
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(1_000);
    expect(await timerMessages(page)).toHaveLength(sent);
    expect(await handled()).toEqual([]);

    await expect(
      page.getByRole("spinbutton", { name: "Minutes read", exact: true }),
    ).toHaveValue("40");
    await expect.poll(handled).toEqual([{ v: 1, type: "stopHandled", timerId: timer.timerId }]);
    await expect.poll(async () => (await f.book.get()).get("activeTimer")).toBeNull();
    // Its first word after returning is the running timer, not the "no
    // timer" it had confirmed before it left.
    expect((await timerMessages(page))[sent].timer).toMatchObject({ timerId: timer.timerId, startedAtMs });
  } finally {
    await f.cleanup();
  }
});

test("an unregistered shell is registered, a hidden page stays silent, and a dropped registration is replaced", async ({
  page,
}) => {
  const f = await fixture();
  page.on("dialog", (dialog) => dialog.dismiss());
  const deviceId = randomUUID();
  // The fixture's admin app is named after the uid.
  const secrets = getFirestore(getApp(f.uid), "secrets");
  const device = secrets.doc(`liveActivityDevices/${f.uid}/devices/${deviceId}`);
  // A shell that tracks its registration as the real one does: null until
  // the page sends `register`, and reported in the hello and timer replies.
  await page.addInitScript((deviceId) => {
    window.shellMessages = [];
    window.shellRegisteredUid = null;
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          bookTracker: {
            postMessage: (message: unknown) => {
              const recorded = message as Recorded;
              window.shellMessages.push(recorded);
              if (recorded.type === "register") window.shellRegisteredUid = recorded.uid as string;
              if (recorded.type === "timer")
                return Promise.resolve({ registeredUid: window.shellRegisteredUid });
              if (recorded.type !== "hello") return Promise.resolve({});
              return Promise.resolve({
                deviceId,
                registeredUid: window.shellRegisteredUid,
                environment: "development",
                pendingStop: null,
              });
            },
          },
        },
      },
    });
  }, deviceId);
  const registers = async () => (await messages(page)).filter((m) => m.type === "register");
  const hashOf = (secret: unknown) => createHash("sha256").update(secret as string, "utf8").digest("hex");
  try {
    await logIn(page, f);
    // The hello reply said "not registered": the page mints a secret
    // through the callable and hands it to the shell.
    await expect.poll(registers).toHaveLength(1);
    const first = (await registers())[0];
    expect(first).toMatchObject({ v: 1, type: "register", uid: f.uid });
    expect(first.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await device.get()).get("secretHash")).toBe(hashOf(first.secret));
    await expect
      .poll(async () => (await timerMessages(page)).at(-1))
      .toEqual({ v: 1, type: "timer", uid: f.uid, timer: null });

    // The app goes to the background; a timer then starts elsewhere.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const sent = (await timerMessages(page)).length;
    const startedAtMs = Date.now() - 60_000;
    const timer = {
      version: 2,
      timerId: randomUUID(),
      operationId: randomUUID(),
      connection: (await f.user.get()).get("timeTracking"),
      state: "local",
      start: new Date(startedAtMs).toISOString(),
      claimedAt: startedAtMs,
      remote: null,
      queueId: null,
      errorCode: null,
    };
    const batch = f.db.batch();
    batch.update(f.book, { activeTimer: timer });
    batch.set(f.user.collection("timerLifecycle").doc("current"), {
      version: 2, state: "active", bookId: f.book.id, timer,
    });
    await batch.commit();
    // The page has the timer (its Stop button shows) but says nothing.
    await expect(
      page.getByRole("button", { name: "Stop the reading timer for Shell reading book", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(500);
    expect(await timerMessages(page)).toHaveLength(sent);

    // Meanwhile the backend refused the shell's secret and it dropped its
    // registration. Back in the foreground the page publishes the timer,
    // learns that from the reply, and registers again.
    await page.evaluate(() => {
      window.shellRegisteredUid = null;
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect
      .poll(async () => (await timerMessages(page)).at(-1)?.timer)
      .toMatchObject({ timerId: timer.timerId, startedAtMs });
    await expect.poll(registers).toHaveLength(2);
    const second = (await registers())[1];
    expect(second.secret).not.toBe(first.secret);
    expect((await device.get()).get("secretHash")).toBe(hashOf(second.secret));
    expect((await messages(page)).filter((m) => m.type === "hello")).toHaveLength(1);
  } finally {
    await secrets.recursiveDelete(secrets.doc(`liveActivityDevices/${f.uid}`));
    await f.cleanup();
  }
});
