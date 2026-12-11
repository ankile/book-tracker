import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';
import { _persistenceKeyName } from '@firebase/auth/internal';
import { hasPersistedUser, persistedUserKey } from '../src/lib/firebase/persistedSession.ts';
import { createResumeMonitor, launchReport } from '../src/lib/launch-timing.ts';
import { isFirestoreAssertion, reloadAfterFirestoreAssertion } from '../src/lib/firebase/firestoreRecovery.ts';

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
  assert.match(db, /const standalone = typeof navigator !== 'undefined'\s*&& \(navigator as Navigator & \{ standalone\?: boolean \}\)\.standalone === true;/);
  assert.match(db, /tabManager: standalone\s*\? persistentSingleTabManager\(\{ forceOwnership: true \}\)\s*: persistentMultipleTabManager\(\),/);
  assert.match(db, /\}\);\nreloadOnFirestoreAssertion\(\);/);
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

test('a dead Firestore client reloads the page once, never in a loop', () => {
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } };
  let reloads = 0;
  const reload = () => { reloads += 1; };
  const assertion = new Error('FIRESTORE (12.16.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)');

  assert.equal(reloadAfterFirestoreAssertion(new Error('permission-denied'), storage, 1_000_000, reload), false);
  assert.equal(stored.size, 0, 'unrelated errors leave no marker');
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000, reload), true);
  assert.equal(reloads, 1);
  // The reloaded page fails again straight away: no second reload.
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_020_000, reload), false);
  assert.equal(reloads, 1);
  // Hours later in the same session, a new failure recovers again.
  assert.equal(reloadAfterFirestoreAssertion(assertion, storage, 1_000_000 + 3_600_000, reload), true);
  assert.equal(reloads, 2);
});

// --- update lifecycle -------------------------------------------------------

function fakeServiceWorker(options: { waiting: boolean; activates: boolean }) {
  const messages: unknown[] = [];
  const listeners = new Set<() => void>();
  let updates = 0;
  const waiting = options.waiting
    ? {
      postMessage(message: unknown) {
        messages.push(message);
        if (options.activates) setTimeout(() => { for (const listener of listeners) listener(); }, 10);
      },
    }
    : null;
  const registration = {
    waiting,
    update: async () => { updates += 1; },
  };
  return {
    messages,
    updates: () => updates,
    registration,
    container: {
      getRegistration: async () => registration,
      addEventListener: (type: string, listener: () => void) => { if (type === 'controllerchange') listeners.add(listener); },
    },
  };
}

function navigation(href: string, willUnload = false) {
  let cancelled = 0;
  return {
    to: { url: new URL(href) },
    willUnload,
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

test('before a new release exists, navigation stays client-side', async () => {
  const worker = fakeServiceWorker({ waiting: true, activates: true });
  const browser = installBrowser(worker.container);
  updatedState.current = false;
  const nav = navigation('https://book.test/finished');
  loadNewReleaseOnNavigate(nav);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(nav.cancelled(), 0);
  assert.deepEqual(worker.messages, []);
  assert.equal(browser.location.href, 'https://book.test/');
});

test('after a release, the next navigation hands over to the waiting worker, then loads the page in full', async () => {
  const worker = fakeServiceWorker({ waiting: true, activates: true });
  const browser = installBrowser(worker.container);
  updatedState.current = true;

  const leaving = navigation('https://book.test/elsewhere', true);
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

test('with no waiting worker the full load happens at once; a worker that never takes over cannot hold it', async () => {
  updatedState.current = true;
  const none = fakeServiceWorker({ waiting: false, activates: false });
  const first = installBrowser(none.container);
  loadNewReleaseOnNavigate(navigation('https://book.test/me'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first.location.href, 'https://book.test/me');

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stuck = fakeServiceWorker({ waiting: true, activates: false });
    const second = installBrowser(stuck.container);
    loadNewReleaseOnNavigate(navigation('https://book.test/to-read'));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.deepEqual(stuck.messages, ['book-tracker:skip-waiting']);
    mock.timers.tick(2_999);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(second.location.href, 'https://book.test/');
    mock.timers.tick(1);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(second.location.href, 'https://book.test/to-read');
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
