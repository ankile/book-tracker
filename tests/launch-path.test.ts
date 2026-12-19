import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';
import { _persistenceKeyName } from '@firebase/auth/internal';
import { hasPersistedUser, persistedUserKey } from '../src/lib/firebase/persistedSession.ts';
import { createResumeMonitor, launchReport, recordPerf } from '../src/lib/launch-timing.ts';
import { DEAD_CLIENT_MESSAGE, isFirestoreAssertion, reloadAfterFirestoreAssertion } from '../src/lib/firebase/firestoreRecovery.ts';
import { ownsCacheOutright } from '../src/lib/firebase/cacheOwnership.ts';
import { isConfirmedOperator } from '../src/lib/admin-gate.ts';
import { ADMIN_UID } from '../src/lib/admin-uid.ts';

// $app/state stands in for SvelteKit's `updated`; the tests drive it.
const updatedState = { current: false, checks: 0 };
Object.assign(globalThis, { __updatedState: updatedState });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '$app/state') {
      const source = 'export const updated = { get current() { return globalThis.__updatedState.current; }, '
        + 'check: async () => { globalThis.__updatedState.checks += 1; return globalThis.__updatedState.current; } };';
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { LAUNCH_TAKEOVER_MS, checkForUpdatesOnResume, loadNewReleaseAtLaunch, loadNewReleaseOnNavigate } = await import('../src/lib/app-update.ts');

test('the persisted-session check reads the key Auth itself writes', () => {
  const apiKey = 'AIzaSy-test-key';
  assert.equal(persistedUserKey(apiKey, '[DEFAULT]'), _persistenceKeyName('authUser', apiKey, '[DEFAULT]'));
  const app = { name: '[DEFAULT]', options: { apiKey } };
  const stored = new Map([[_persistenceKeyName('authUser', apiKey, '[DEFAULT]'), '{"uid":"u"}']]);
  assert.equal(hasPersistedUser(app, { getItem: (key) => stored.get(key) ?? null }), true);
  assert.equal(hasPersistedUser(app, { getItem: () => null }), false);
  assert.equal(hasPersistedUser({ ...app, name: 'other' }, { getItem: (key) => stored.get(key) ?? null }), false);
});

test('auth reports the first auth event and the shell reads the persisted session before Auth answers', () => {
  const auth = readFileSync('src/lib/firebase/auth.ts', 'utf8');
  assert.match(auth, /onAuthStateChanged\(auth, \(u\) => \{\s*markLaunch\('auth-first'/);
  const shell = readFileSync('src/lib/components/AppShell.svelte', 'utf8');
  assert.match(shell, /const resumingSession = hasPersistedSession\(\);/);
  // The placeholder layout renders a disabled navbar and no page: children
  // render only in the branch where Auth has produced a user.
  assert.match(shell, /\{#if \$user === undefined && resumingSession\}\s*<div class="app-view">\s*<Navbar pending \/>\s*<main>\s*<LaunchScreen resuming \/>\s*<\/main>\s*<\/div>/);
  assert.equal(shell.match(/\{@render children\(\)\}/g)?.length, 1);
  assert.match(shell, /\{#if \$user\}\s*<Navbar \/>\s*<EmailVerificationBanner \/>\s*<main>\s*\{@render children\(\)\}/);
  const navbar = readFileSync('src/lib/components/Navbar.svelte', 'utf8');
  assert.match(navbar, /disabled=\{pending\}/);
});

test('the installed iPhone app takes single-tab ownership of the Firestore cache; tabs keep multi-tab', () => {
  const db = readFileSync('src/lib/firebase/db.ts', 'utf8');
  assert.match(db, /const singleWindow = typeof window !== 'undefined'\s*&& ownsCacheOutright\(navigator as Navigator & \{ standalone\?: boolean \}, nativeShell\(\) !== null\);/);
  assert.match(db, /tabManager: singleWindow\s*\? persistentSingleTabManager\(\{ forceOwnership: true \}\)\s*: persistentMultipleTabManager\(\),/);
  assert.match(db, /\}\);\nreloadOnFirestoreAssertion\(\);/);
});

test('only an iPhone or iPad home-screen app or the iPhone app shell owns the cache outright; a Mac web app can open several windows', () => {
  const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  const iPadMini = 'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  // iPadOS requests the desktop site: a Mac user agent, but a touch screen.
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: iPhone, maxTouchPoints: 5 }, false), true);
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: iPadMini, maxTouchPoints: 5 }, false), true);
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: mac, maxTouchPoints: 5 }, false), true, 'iPad, desktop site');
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: mac, maxTouchPoints: 0 }, false), false, 'Mac web app (Add to Dock)');
  assert.equal(ownsCacheOutright({ standalone: false, userAgent: iPhone, maxTouchPoints: 5 }, false), false, 'Safari tab on iPhone');
  assert.equal(ownsCacheOutright({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0', maxTouchPoints: 0 }, false), false);
  // The iPhone app's shell: a WKWebView, which reports no standalone.
  assert.equal(ownsCacheOutright({ userAgent: iPhone, maxTouchPoints: 5 }, true), true, 'iPhone app shell');
});

test('resume timing measures only real returns from the background, one sample each', async () => {
  let clock = 0;
  const probes: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  const onVisibility = createResumeMonitor(
    () => new Promise<void>((resolve, reject) => probes.push({ resolve, reject })),
    () => clock,
    30_000,
  );
  const before = launchReport().resumes.length;
  const resumes = () => launchReport().resumes.slice(before);

  onVisibility('visible'); // no prior hide: nothing to measure
  onVisibility('hidden'); clock += 5_000; onVisibility('visible');
  assert.equal(probes.length, 0, 'a short switch is not measured');

  onVisibility('hidden'); clock += 20_000; onVisibility('hidden'); clock += 40_000; onVisibility('visible');
  assert.equal(probes.length, 1);
  assert.deepEqual(resumes(), [{ hiddenMs: 60_000, serverMs: null, outcome: 'pending' }]);

  // A stalled probe stays pending; the next resume is measured separately.
  onVisibility('hidden'); clock += 31_000; onVisibility('visible');
  clock += 900;
  probes[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  onVisibility('hidden'); clock += 45_000; onVisibility('visible');
  clock += 2_500;
  probes[2].reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(resumes(), [
    { hiddenMs: 60_000, serverMs: null, outcome: 'pending' },
    { hiddenMs: 31_000, serverMs: 900, outcome: 'server' },
    { hiddenMs: 45_000, serverMs: 2_500, outcome: 'failed', code: 'unavailable' },
  ]);
});

test('the reload trigger matches the SDK\'s own assertion message and nothing else', () => {
  // The browser build's fail(): `FIRESTORE (${version}) INTERNAL ASSERTION FAILED: ${message} (ID: …)`.
  const sdk = readFileSync('node_modules/@firebase/firestore/dist/common-456515ba.esm.js', 'utf8');
  assert.match(sdk, /`FIRESTORE \(\$\{\w+\}\) INTERNAL ASSERTION FAILED: \$\{\w+\} \(ID: /);
  assert.equal(isFirestoreAssertion(new Error('FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)')), true);
  assert.equal(isFirestoreAssertion(new Error('FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: AsyncQueue is already failed: x (ID: b815)')), true);
  for (const other of [
    new Error('Failed to get document because the client is offline.'),
    Object.assign(new Error('internal'), { code: 'internal' }),
    'FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: as a string',
    new Error('Wrapped: FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: x'),
    undefined,
  ]) {
    assert.equal(isFirestoreAssertion(other), false, String(other));
  }
});

test('a dead Firestore client reloads a bounded number of times, then says so', () => {
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } };
  let reloads = 0;
  const reload = () => { reloads += 1; };
  const reports: string[] = [];
  const report = (message: string) => { reports.push(message); };
  const assertion = new Error('FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)');
  const hour = 3_600_000;

  assert.equal(reloadAfterFirestoreAssertion(new Error('permission-denied'), storage, 1_000_000, reload, report), false);
  assert.equal(stored.size, 0, 'unrelated errors leave no marker');
  assert.deepEqual(reports, [], 'unrelated errors are not reported here');
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000, reload, report), true);
  assert.equal(reloads, 1);
  assert.deepEqual(reports, []);
  // The reloaded page fails again straight away: no second reload, and the
  // user is told the page can no longer save.
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_020_000, reload, report), false);
  assert.equal(reloads, 1);
  assert.deepEqual(reports, [DEAD_CLIENT_MESSAGE]);
  // Hours later in the same session, a new failure recovers again, once.
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000 + hour, reload, report), true);
  assert.equal(reloads, 2);
  // An assertion that recurs on every page, however far apart, stops there.
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000 + 2 * hour, reload, report), false);
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000 + 30 * hour, reload, report), false);
  assert.equal(reloads, 2);
  assert.deepEqual(reports, [DEAD_CLIENT_MESSAGE, DEAD_CLIENT_MESSAGE, DEAD_CLIENT_MESSAGE]);
});

test('the reload recovery reports through the app error banner', () => {
  const source = readFileSync('src/lib/firebase/firestoreRecovery.ts', 'utf8');
  assert.match(source, /^import \{ addError \} from '\.\.\/stores\/errors\.ts';$/m);
  assert.match(source, /reloadAfterFirestoreAssertion\(reason, sessionStorage, Date\.now\(\), \(\) => location\.reload\(\), addError\)/);
});

// --- update lifecycle -------------------------------------------------------

function fakeServiceWorker(options: { waiting: boolean; activates: boolean; controlled?: boolean }) {
  const messages: unknown[] = [];
  const listeners = new Set<() => void>();
  let updates = 0;
  const makeWaiting = () => ({
    postMessage(message: unknown) {
      messages.push(message);
      if (options.activates) setTimeout(() => { for (const listener of listeners) listener(); }, 10);
    },
  });
  const registration: { waiting: ReturnType<typeof makeWaiting> | null; update(): Promise<void> } = {
    waiting: options.waiting ? makeWaiting() : null,
    update: async () => { updates += 1; },
  };
  return {
    messages,
    updates: () => updates,
    registration,
    // The new worker takes control now, for a test that must see the page
    // before and after it does without racing a timer.
    takeControl: () => { for (const listener of listeners) listener(); },
    // The browser fills in `waiting` on the live registration object when an
    // install finishes.
    finishInstall: () => { registration.waiting = makeWaiting(); },
    container: {
      controller: (options.controlled === false ? null : {}) as object | null,
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
      addEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') listeners.add(listener); },
      removeEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') listeners.delete(listener); },
    },
    controllerListeners: () => listeners.size,
  };
}

function navigation(href: string, options: { type?: string; from?: string; willUnload?: boolean } = {}) {
  let cancelled = 0;
  return {
    type: options.type ?? 'link',
    from: { url: new URL(options.from ?? 'https://book.test/') },
    to: { url: new URL(href) },
    willUnload: options.willUnload ?? false,
    cancel: () => { cancelled += 1; },
    cancelled: () => cancelled,
  };
}

function installBrowser(container: unknown) {
  const location = { href: 'https://book.test/' };
  const listeners = new Map<string, () => void>();
  const capture = new Map<string, unknown>();
  const document = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void, options?: unknown) => {
      listeners.set(type, listener);
      capture.set(type, options);
    },
    removeEventListener: (type: string) => listeners.delete(type),
  };
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: container }, configurable: true });
  Object.assign(globalThis, { location, document });
  return { location, document, listeners, capture };
}

// The page as the root layout mounts it: the resume hook holds the ready
// registration that navigations consult.
async function mountPage(container: unknown) {
  const browser = installBrowser(container);
  const stop = checkForUpdatesOnResume();
  await new Promise((resolve) => setTimeout(resolve, 0));
  stop();
  return browser;
}

test('before a new release exists, navigation stays client-side', async () => {
  const worker = fakeServiceWorker({ waiting: true, activates: true });
  const browser = await mountPage(worker.container);
  updatedState.current = false;
  const nav = navigation('https://book.test/finished');
  loadNewReleaseOnNavigate(nav);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(nav.cancelled(), 0);
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.location.href, 'https://book.test/');
});

test('after a release, the next link tap hands over to the waiting worker, then loads the page in full', async () => {
  const worker = fakeServiceWorker({ waiting: true, activates: false });
  const browser = await mountPage(worker.container);
  updatedState.current = true;

  const leaving = navigation('https://book.test/elsewhere', { willUnload: true });
  loadNewReleaseOnNavigate(leaving);
  assert.equal(leaving.cancelled(), 0, 'a navigation that unloads the page already loads the new release');

  const nav = navigation('https://book.test/finished?x=1');
  loadNewReleaseOnNavigate(nav);
  assert.equal(nav.cancelled(), 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting']);
  assert.equal(browser.location.href, 'https://book.test/', 'waits for the new worker to take control');
  worker.takeControl();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(browser.location.href, 'https://book.test/finished?x=1');
});

test('while the new worker is still installing (or failed to), navigation stays client-side on this release', async () => {
  const worker = fakeServiceWorker({ waiting: false, activates: true });
  const browser = await mountPage(worker.container);
  updatedState.current = true;

  const early = navigation('https://book.test/me');
  loadNewReleaseOnNavigate(early);
  assert.equal(early.cancelled(), 0, 'a reload now would be answered with the same old shell');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.location.href, 'https://book.test/');

  // The install finishes later: the held registration sees it without a lookup.
  worker.finishInstall();
  const later = navigation('https://book.test/to-read');
  loadNewReleaseOnNavigate(later);
  assert.equal(later.cancelled(), 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting']);
  assert.equal(browser.location.href, 'https://book.test/to-read');
});

test('a page no worker controls loads the new release from the network at once', async () => {
  const worker = fakeServiceWorker({ waiting: false, activates: false, controlled: false });
  const browser = await mountPage(worker.container);
  updatedState.current = true;
  const nav = navigation('https://book.test/me');
  loadNewReleaseOnNavigate(nav);
  assert.equal(nav.cancelled(), 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(browser.location.href, 'https://book.test/me');
});

test('only a link tap to another page hands over: goto, back/forward and same-page query changes stay client-side', async () => {
  const worker = fakeServiceWorker({ waiting: true, activates: true });
  const browser = await mountPage(worker.container);
  updatedState.current = true;
  const stay = [
    // Admin search rewrites its query per keystroke with goto(…, { replaceState, keepFocus }).
    navigation('https://book.test/admin?q=a', { type: 'goto', from: 'https://book.test/admin' }),
    // Back-swipe: cancelling a popstate rewinds history, so a reload would add an entry.
    navigation('https://book.test/finished', { type: 'popstate', from: 'https://book.test/me' }),
    navigation('https://book.test/me', { type: 'form', from: 'https://book.test/finished' }),
    // A URL-backed tab on the same page.
    navigation('https://book.test/admin?tab=authors', { from: 'https://book.test/admin?tab=works' }),
  ];
  for (const nav of stay) {
    loadNewReleaseOnNavigate(nav);
    assert.equal(nav.cancelled(), 0, `${nav.type} to ${nav.to.url.href}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.location.href, 'https://book.test/');
});

test('a waiting worker that never takes over cannot hold the full load', async () => {
  const stuck = fakeServiceWorker({ waiting: true, activates: false });
  const browser = await mountPage(stuck.container);
  updatedState.current = true;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    loadNewReleaseOnNavigate(navigation('https://book.test/to-read'));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.deepEqual(stuck.messages, ['book-tracker:skip-waiting']);
    mock.timers.tick(2_999);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(browser.location.href, 'https://book.test/');
    mock.timers.tick(1);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(browser.location.href, 'https://book.test/to-read');
  } finally {
    mock.timers.reset();
  }
});

test('returning to the foreground checks for a new release and a new worker', async () => {
  const worker = fakeServiceWorker({ waiting: false, activates: false });
  const browser = installBrowser(worker.container);
  updatedState.checks = 0;
  const stop = checkForUpdatesOnResume();
  const onChange = browser.listeners.get('visibilitychange');
  assert.ok(onChange);

  browser.document.visibilityState = 'hidden';
  onChange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(updatedState.checks, 0);
  assert.equal(worker.updates(), 0);

  browser.document.visibilityState = 'visible';
  onChange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(updatedState.checks, 1);
  assert.equal(worker.updates(), 1);

  stop();
  assert.equal(browser.listeners.has('visibilitychange'), false);
});

// --- launch handover ----------------------------------------------------------

// A registration whose worker installs when the test says: `waiting` is set
// before the installing worker reports `installed`, as browsers do.
function launchWorker(options: { waiting?: boolean; activates?: boolean; controlled?: boolean } = {}) {
  const messages: unknown[] = [];
  const controllerListeners = new Set<() => void>();
  const updateFound = new Set<() => void>();
  const waitingWorker = () => ({
    postMessage(message: unknown) {
      messages.push(message);
      if (options.activates ?? true) setTimeout(() => { for (const listener of controllerListeners) listener(); }, 10);
    },
  });
  const registration = {
    waiting: options.waiting ? waitingWorker() : null as ReturnType<typeof waitingWorker> | null,
    installing: null as null | { state: string; addEventListener(type: string, listener: () => void): void; listeners: Array<() => void> },
    addEventListener: (type: string, listener: () => void) => { if (type === 'updatefound') updateFound.add(listener); },
    update: async () => {},
  };
  const startInstall = () => {
    const worker = { state: 'installing', listeners: [] as Array<() => void>, addEventListener(type: string, listener: () => void) { if (type === 'statechange') this.listeners.push(listener); } };
    registration.installing = worker;
    for (const listener of updateFound) listener();
    return () => {
      registration.installing = null;
      registration.waiting = waitingWorker();
      worker.state = 'installed';
      for (const listener of worker.listeners) listener();
    };
  };
  return {
    messages,
    registration,
    startInstall,
    // The waiting worker activates and takes control, as the browser does.
    takeControl: () => {
      registration.waiting = null;
      for (const listener of controllerListeners) listener();
    },
    container: {
      controller: options.controlled === false ? null : {},
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
      addEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') controllerListeners.add(listener); },
      removeEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') controllerListeners.delete(listener); },
    },
  };
}

function launchBrowser(container: unknown, session: Map<string, string> = new Map()) {
  const browser = installBrowser(container);
  let reloads = 0;
  Object.assign(browser.location, { reload: () => { reloads += 1; } });
  Object.assign(globalThis, {
    sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value) },
  });
  return { ...browser, session, reloads: () => reloads };
}

const settle = async (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test('at an untouched launch, a release already installed takes over and the page reloads into it', async () => {
  const worker = launchWorker({ waiting: true });
  const browser = launchBrowser(worker.container);
  loadNewReleaseAtLaunch();
  await settle();
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting']);
  assert.equal(browser.reloads(), 1);
  assert.equal(browser.session.size, 1);
  assert.equal(browser.listeners.has('pointerdown'), false, 'a tap during the handover changes nothing');
  // The reloaded page, still this session, never hands over at launch again.
  const again = launchBrowser(launchWorker({ waiting: true }).container, browser.session);
  loadNewReleaseAtLaunch();
  await settle();
  assert.equal(again.reloads(), 0);
});

test('a release that finishes installing during an untouched launch takes over then', async () => {
  const worker = launchWorker();
  const browser = launchBrowser(worker.container);
  loadNewReleaseAtLaunch();
  await settle();
  assert.equal(browser.reloads(), 0, 'nothing waiting yet');
  const finish = worker.startInstall();
  await settle();
  assert.equal(browser.reloads(), 0, 'still installing');
  finish();
  await settle();
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting']);
  assert.equal(browser.reloads(), 1);
});

test('an install already running when the page mounts takes over when it finishes', async () => {
  const worker = launchWorker();
  const browser = launchBrowser(worker.container);
  // updatefound fired before the page could listen for it.
  const finish = worker.startInstall();
  loadNewReleaseAtLaunch();
  await settle();
  assert.equal(browser.reloads(), 0, 'still installing');
  finish();
  await settle();
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting']);
  assert.equal(browser.reloads(), 1);
});

test('unmounting the layout calls the launch handover off and clears its timer', async (t) => {
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');
  const clearTimeoutSpy = t.mock.method(globalThis, 'clearTimeout');
  const worker = launchWorker();
  const browser = launchBrowser(worker.container);
  const unmount = loadNewReleaseAtLaunch();
  const window = setTimeoutSpy.mock.calls.find((call) => call.arguments[1] === LAUNCH_TAKEOVER_MS);
  assert.ok(window, 'the launch window is timed');
  await settle();
  const finish = worker.startInstall();
  unmount();
  assert.ok(clearTimeoutSpy.mock.calls.some((call) => call.arguments[0] === window.result), 'its timer is cleared');
  assert.equal(browser.listeners.has('pointerdown'), false);
  assert.equal(browser.listeners.has('keydown'), false);
  finish();
  await settle();
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.reloads(), 0);
});

test('a tap or a key before the install finishes leaves the new release to the next link tap', async () => {
  for (const type of ['pointerdown', 'keydown']) {
    const worker = launchWorker();
    const browser = launchBrowser(worker.container);
    loadNewReleaseAtLaunch();
    await settle();
    const finish = worker.startInstall();
    const touch = browser.listeners.get(type);
    assert.ok(touch, type);
    // Capture: a control that stops its event still counts as a touch.
    assert.equal(browser.capture.get(type), true, `${type} listens in the capture phase`);
    touch();
    finish();
    await settle();
    assert.deepEqual(worker.messages, [], type);
    assert.equal(browser.reloads(), 0, type);
    assert.equal(browser.listeners.has(type), false, `${type} listener removed`);
  }
});

test('an install that finishes after the launch window, or while the page is hidden, does not reload it', async () => {
  const late = launchWorker();
  const lateBrowser = launchBrowser(late.container);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    loadNewReleaseAtLaunch();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    const finish = late.startInstall();
    mock.timers.tick(LAUNCH_TAKEOVER_MS);
    finish();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.deepEqual(late.messages, []);
    assert.equal(lateBrowser.reloads(), 0);
    assert.equal(lateBrowser.listeners.has('pointerdown'), false);
  } finally {
    mock.timers.reset();
  }
  const hidden = launchWorker();
  const hiddenBrowser = launchBrowser(hidden.container);
  loadNewReleaseAtLaunch();
  await settle();
  const finish = hidden.startInstall();
  hiddenBrowser.document.visibilityState = 'hidden';
  finish();
  await settle();
  assert.deepEqual(hidden.messages, []);
  assert.equal(hiddenBrowser.reloads(), 0);
});

test('a first visit, with no worker in control, has no launch handover', async () => {
  const worker = launchWorker({ waiting: true, controlled: false });
  const browser = launchBrowser(worker.container);
  loadNewReleaseAtLaunch();
  await settle();
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.reloads(), 0);
  assert.equal(browser.listeners.has('pointerdown'), false);
});

test('a new worker that never takes control still reloads once, and the session does not hand over again', async () => {
  const stuck = launchWorker({ waiting: true, activates: false });
  const browser = launchBrowser(stuck.container);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    loadNewReleaseAtLaunch();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.deepEqual(stuck.messages, ['book-tracker:skip-waiting']);
    mock.timers.tick(3_000);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(browser.reloads(), 1);
  } finally {
    mock.timers.reset();
  }
  const reloaded = launchBrowser(launchWorker({ waiting: true, activates: false }).container, browser.session);
  loadNewReleaseAtLaunch();
  await settle();
  assert.equal(reloaded.reloads(), 0);
});

// A fresh copy of the module: the hold is module state for the page's life.
async function freshAppUpdate(tag: string) {
  return import(`../src/lib/app-update.ts?${tag}`) as Promise<typeof import('../src/lib/app-update.ts')>;
}

test('a lock-screen stop filed during the launch window calls the handover off', async () => {
  const { holdLaunchRelease, loadNewReleaseAtLaunch: launch } = await freshAppUpdate('held-during');
  const worker = launchWorker();
  const browser = launchBrowser(worker.container);
  launch();
  await settle();
  const finish = worker.startInstall();
  holdLaunchRelease();
  finish();
  await settle();
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.reloads(), 0);
  assert.equal(browser.listeners.has('pointerdown'), false, 'its listeners are removed');
});

test('a stop filed before the launch handover starts keeps it from starting', async () => {
  const { holdLaunchRelease, loadNewReleaseAtLaunch: launch } = await freshAppUpdate('held-before');
  holdLaunchRelease();
  const worker = launchWorker({ waiting: true });
  const browser = launchBrowser(worker.container);
  launch();
  await settle();
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.reloads(), 0);
  assert.equal(browser.listeners.has('pointerdown'), false);
});

test('a stop filed while the new worker is taking over keeps the page: no reload under the stop flow', async () => {
  const {
    checkForUpdatesOnResume: resume, holdLaunchRelease, loadNewReleaseAtLaunch: launch, loadNewReleaseOnNavigate: onNavigate,
  } = await freshAppUpdate('held-in-flight');
  const worker = launchWorker({ waiting: true, activates: false });
  const browser = launchBrowser(worker.container);
  const unmount = resume();
  launch();
  await settle();
  assert.deepEqual(worker.messages, ['book-tracker:skip-waiting'], 'the handover is in flight');
  // The shell's hello reply carries a pending stop: requestStop holds.
  holdLaunchRelease();
  worker.takeControl();
  await settle();
  assert.equal(browser.reloads(), 0);
  // The page now runs the old release under the new worker. No version
  // check has run (updated.current is false), yet the next link tap loads
  // the new release.
  updatedState.current = false;
  const nav = navigation('https://book.test/finished');
  onNavigate(nav);
  assert.equal(nav.cancelled(), 1);
  await settle(0);
  assert.equal(browser.location.href, 'https://book.test/finished');
  unmount();
});

test('a first install claiming the page is its own release: link taps stay client-side', async () => {
  const { checkForUpdatesOnResume: resume, loadNewReleaseOnNavigate: onNavigate } = await freshAppUpdate('first-install');
  const worker = fakeServiceWorker({ waiting: false, activates: false, controlled: false });
  const browser = installBrowser(worker.container);
  const unmount = resume();
  await settle(0);
  // The first worker claims the page (clients.claim).
  worker.container.controller = {};
  worker.takeControl();
  // A newer release ships while its worker is still installing: the
  // current worker would answer a full load with this same release.
  updatedState.current = true;
  try {
    const nav = navigation('https://book.test/finished');
    onNavigate(nav);
    assert.equal(nav.cancelled(), 0);
    await settle(0);
    assert.equal(browser.location.href, 'https://book.test/');
    // Later another tab hands over to that release: this page's worker is
    // now replaced, and the next tap loads the new release.
    worker.takeControl();
    const later = navigation('https://book.test/me');
    onNavigate(later);
    assert.equal(later.cancelled(), 1);
    await settle(0);
    assert.equal(browser.location.href, 'https://book.test/me');
  } finally {
    updatedState.current = false;
  }
  unmount();
});

test('a page whose worker another tab replaced loads the new release on the next link tap', async () => {
  const { checkForUpdatesOnResume: resume, loadNewReleaseOnNavigate: onNavigate } = await freshAppUpdate('replaced');
  // Controlled, nothing waiting: another tab told the new worker to take over.
  const worker = fakeServiceWorker({ waiting: false, activates: false });
  const browser = installBrowser(worker.container);
  const unmount = resume();
  await settle(0);
  updatedState.current = true;
  try {
    const before = navigation('https://book.test/me');
    onNavigate(before);
    assert.equal(before.cancelled(), 0, 'the old worker would answer with this release');
    worker.takeControl();
    const after = navigation('https://book.test/finished');
    onNavigate(after);
    assert.equal(after.cancelled(), 1);
    await settle(0);
    assert.deepEqual(worker.messages, [], 'nothing is waiting to be told');
    assert.equal(browser.location.href, 'https://book.test/finished');
  } finally {
    updatedState.current = false;
  }
  unmount();
  assert.equal(worker.controllerListeners(), 0, 'unmounting removes its controllerchange listener');
});

test('filing a lock-screen stop holds the launch handover before the stop flow sees it', () => {
  const source = readFileSync(new URL('../src/lib/native/stopRequests.ts', import.meta.url), 'utf8');
  assert.match(source, /export function requestStop\(request: StopRequest\): void \{\n(?: *\/\/[^\n]*\n)* {2}holdLaunchRelease\(\);\n {2}pending\.set\(request\);/);
});

test('the root layout runs all three update hooks', () => {
  const layout = readFileSync(new URL('../src/routes/+layout.svelte', import.meta.url), 'utf8');
  for (const hook of ['onMount(checkForUpdatesOnResume);', 'onMount(loadNewReleaseAtLaunch);', 'beforeNavigate(loadNewReleaseOnNavigate);']) {
    assert.ok(layout.includes(`\n  ${hook}\n`), hook);
  }
});

// --- admin console gate ------------------------------------------------------

function fakeAuth(user: { uid: string; emailVerified: boolean; verifiedOnServer?: boolean } | null) {
  const calls: string[] = [];
  let restored = false;
  const current = user && {
    uid: user.uid,
    emailVerified: user.emailVerified,
    reload: async () => { calls.push('reload'); current!.emailVerified = user.verifiedOnServer ?? user.emailVerified; },
    getIdToken: async (force: boolean) => { calls.push(`token:${force}`); return 't'; },
  };
  return {
    calls,
    auth: {
      authStateReady: async () => { calls.push('ready'); restored = true; },
      get currentUser() { return restored ? current : null; },
    },
  };
}

test('the admin console opens only for the operator UID with a verified email, checked against the server', async () => {
  const stranger = fakeAuth({ uid: 'another-reader', emailVerified: true });
  assert.equal(await isConfirmedOperator(stranger.auth), false);
  assert.deepEqual(stranger.calls, ['ready'], 'nothing is refreshed for a non-operator');

  assert.equal(await isConfirmedOperator(fakeAuth(null).auth), false);

  // Waits for Auth's restore: before it, currentUser is still null.
  const verified = fakeAuth({ uid: ADMIN_UID, emailVerified: true });
  assert.equal(await isConfirmedOperator(verified.auth), true);
  assert.deepEqual(verified.calls.toSorted(), ['ready', 'reload', 'token:true']);

  // A stale local flag is re-read from the server, both ways.
  assert.equal(await isConfirmedOperator(fakeAuth({ uid: ADMIN_UID, emailVerified: true, verifiedOnServer: false }).auth), false);
  assert.equal(await isConfirmedOperator(fakeAuth({ uid: ADMIN_UID, emailVerified: false, verifiedOnServer: true }).auth), true);
});

test('a cold launch to an admin URL draws the app shell first; the console waits for the gate', () => {
  // A load function waiting on Auth would hold back every layout, root included.
  assert.throws(() => readFileSync('src/routes/admin/+layout.ts', 'utf8'), { code: 'ENOENT' });
  const layout = readFileSync('src/routes/admin/+layout.svelte', 'utf8');
  assert.match(layout, /const access = isConfirmedOperator\(auth\);/);
  assert.equal(layout.match(/\{@render children\(\)\}/g)?.length, 1);
  assert.match(layout, /\{#await access then operator\}\s*\{#if operator\}\s*\{@render children\(\)\}\s*\{:else\}/);
  // Catalog listeners start only once the gate has passed.
  assert.match(layout, /\$derived\(confirmed \? adminCatalogOwner\(/);
  assert.match(layout, /access\.then\(\(operator\) => \{ confirmed = operator; \}/);
});

test('recordPerf keeps a bounded ring buffer exposed by launchReport', () => {
  for (let i = 0; i < 65; i += 1) {
    recordPerf('test-ring', i + 0.4, { index: i });
  }
  const { events } = launchReport();
  assert.equal(events.length, 60);
  assert.equal(events[0].name, 'test-ring');
  assert.equal(events[0].ms, 5);
  assert.deepEqual(events[0].detail, { index: 5 });
  assert.equal(events[59].ms, 64);
  assert.deepEqual(events[59].detail, { index: 64 });
});
