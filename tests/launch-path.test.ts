import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';
import { _persistenceKeyName } from '@firebase/auth/internal';
import { hasPersistedUser, persistedUserKey } from '../src/lib/firebase/persistedSession.ts';
import { createResumeMonitor, launchReport } from '../src/lib/launch-timing.ts';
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
const { checkForUpdatesOnResume, loadNewReleaseOnNavigate } = await import('../src/lib/app-update.ts');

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
  assert.match(db, /const singleWindow = typeof navigator !== 'undefined'\s*&& ownsCacheOutright\(navigator as Navigator & \{ standalone\?: boolean \}\);/);
  assert.match(db, /tabManager: singleWindow\s*\? persistentSingleTabManager\(\{ forceOwnership: true \}\)\s*: persistentMultipleTabManager\(\),/);
  assert.match(db, /\}\);\nreloadOnFirestoreAssertion\(\);/);
});

test('only an iPhone or iPad home-screen app owns the cache outright; a Mac web app can open several windows', () => {
  const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  const iPadMini = 'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  // iPadOS requests the desktop site: a Mac user agent, but a touch screen.
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: iPhone, maxTouchPoints: 5 }), true);
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: iPadMini, maxTouchPoints: 5 }), true);
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: mac, maxTouchPoints: 5 }), true, 'iPad, desktop site');
  assert.equal(ownsCacheOutright({ standalone: true, userAgent: mac, maxTouchPoints: 0 }), false, 'Mac web app (Add to Dock)');
  assert.equal(ownsCacheOutright({ standalone: false, userAgent: iPhone, maxTouchPoints: 5 }), false, 'Safari tab on iPhone');
  assert.equal(ownsCacheOutright({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0', maxTouchPoints: 0 }), false);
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
    // The browser fills in `waiting` on the live registration object when an
    // install finishes.
    finishInstall: () => { registration.waiting = makeWaiting(); },
    container: {
      controller: options.controlled === false ? null : {},
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
      addEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') listeners.add(listener); },
    },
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
  const document = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: container }, configurable: true });
  Object.assign(globalThis, { location, document });
  return { location, document, listeners };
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
  const worker = fakeServiceWorker({ waiting: true, activates: true });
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
  await new Promise((resolve) => setTimeout(resolve, 30));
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
