import {fileURLToPath} from 'node:url';

const TEST_PROJECT = 'book-tracker-test';
const DEAD_LOCAL_EMULATOR = '127.0.0.1:1';

function isLocalEmulator(value: string | undefined): boolean {
  return /^(?:127\.0\.0\.1|localhost):\d+$/.test(value ?? '');
}

process.env.GCLOUD_PROJECT = TEST_PROJECT;
process.env.GOOGLE_CLOUD_PROJECT = TEST_PROJECT;
process.env.FIREBASE_CONFIG = JSON.stringify({projectId: TEST_PROJECT});
process.env.GOOGLE_APPLICATION_CREDENTIALS = fileURLToPath(
  new URL('./credentials-do-not-exist.json', import.meta.url),
);

if (!isLocalEmulator(process.env.FIRESTORE_EMULATOR_HOST)) {
  process.env.FIRESTORE_EMULATOR_HOST = DEAD_LOCAL_EMULATOR;
}
if (!isLocalEmulator(process.env.FIREBASE_AUTH_EMULATOR_HOST)) {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = DEAD_LOCAL_EMULATOR;
}

// No test may reach a real service. Tests that load Functions code outside
// the emulator (time-tracking-emulator.test.ts, decoders.test.ts) would
// otherwise send a forgotten request to production Threeggle or Toggl.
// Only loopback stays open, for the local emulators the SDKs talk to. A
// refused call throws, and because code under test may catch it, it also
// fails the test that made it, or the run when no test was active. A test
// that mocks fetch with t.mock.method(globalThis, 'fetch', ...) replaces
// the guard for its own duration only.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;
const unmockedFetches: string[] = [];
globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
  const target = input instanceof Request ? input.url : String(input);
  if (LOOPBACK.has(new URL(target).hostname)) return realFetch(input, init);
  unmockedFetches.push(target);
  return Promise.reject(new Error(
    `Network access is disabled in tests (fetch ${target}). Mock fetch explicitly.`,
  ));
};
function unmockedFetchFailure(): Error | null {
  if (!unmockedFetches.length) return null;
  return new Error(`Unmocked network fetch: ${unmockedFetches.splice(0).join(', ')}`);
}
// Only in a process whose entry is a test file: a hook makes node:test
// report a run, so the --test runner that spawns one process per file, or
// a script that loads this preload, would otherwise print a report of its
// own. Those still fail the run on exit below.
if (
  /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? '') &&
  !process.execArgv.includes('--test')
) {
  const {afterEach} = await import('node:test');
  afterEach(() => {
    const failure = unmockedFetchFailure();
    if (failure) throw failure;
  });
}
process.on('exit', () => {
  const failure = unmockedFetchFailure();
  if (!failure) return;
  console.error(failure.message);
  process.exitCode = 1;
});
