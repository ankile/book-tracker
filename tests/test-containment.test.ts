import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {deleteApp, initializeApp} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';

const setupPath = fileURLToPath(new URL('./setup.ts', import.meta.url));

function assertedEnvironment(source: NodeJS.ProcessEnv): void {
  assert.equal(source.GCLOUD_PROJECT, 'book-tracker-test');
  assert.equal(source.GOOGLE_CLOUD_PROJECT, 'book-tracker-test');
  assert.deepEqual(JSON.parse(source.FIREBASE_CONFIG ?? ''), {projectId: 'book-tracker-test'});
  assert.match(source.FIRESTORE_EMULATOR_HOST ?? '', /^(?:127\.0\.0\.1|localhost):\d+$/);
  assert.match(source.FIREBASE_AUTH_EMULATOR_HOST ?? '', /^(?:127\.0\.0\.1|localhost):\d+$/);
  assert.match(source.GOOGLE_APPLICATION_CREDENTIALS ?? '', /credentials-do-not-exist\.json$/);
}

test('every root test process starts inside a non-production Firebase target', async () => {
  assertedEnvironment(process.env);

  const app = initializeApp({}, `containment-${Date.now()}`);
  assert.equal(Reflect.get(getFirestore(app), 'projectId'), 'book-tracker-test');
  await deleteApp(app);
});

test('the root preload replaces hostile inherited Firebase configuration', () => {
  const script = `console.log(JSON.stringify({
    GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    FIREBASE_CONFIG: process.env.FIREBASE_CONFIG,
    FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
    FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  }))`;
  const result = spawnSync(process.execPath, ['--import', setupPath, '--eval', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GCLOUD_PROJECT: 'book-tracker-d8f24',
      GOOGLE_CLOUD_PROJECT: 'book-tracker-d8f24',
      FIREBASE_CONFIG: JSON.stringify({projectId: 'book-tracker-d8f24'}),
      FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443',
      FIREBASE_AUTH_EMULATOR_HOST: 'identitytoolkit.googleapis.com:443',
      GOOGLE_APPLICATION_CREDENTIALS: '/real-looking-production-key.json',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assertedEnvironment(JSON.parse(result.stdout) as NodeJS.ProcessEnv);
});

test('Admin emulator tests contain direct single-file runs before Firebase imports', async () => {
  const packageJson = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as {scripts: {['test:rules']: string}};
  const relativePaths = [...packageJson.scripts['test:rules'].matchAll(
    /tests\/([a-z0-9-]+)\.test\.\*/g,
  )].map((match) => `./${match[1]}.test.ts`);
  assert.ok(relativePaths.length > 0, 'test:rules must name its emulator test files');

  for (const relativePath of relativePaths) {
    const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    if (!source.includes('firebase-admin/')) continue;
    assert.ok(
      source.startsWith("import './setup.ts';\n"),
      `${relativePath} must load the fail-closed Firebase setup first`,
    );
  }
});

// Runs one test file under the root preload, as `npm run test:unit` does.
function runUnderSetup(source: string): {status: number | null; output: string} {
  const directory = mkdtempSync(join(tmpdir(), 'fetch-guard-'));
  try {
    const file = join(directory, 'probe.test.mjs');
    writeFileSync(file, source);
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT; // the probe is a run of its own
    const result = spawnSync(process.execPath, ['--import', setupPath, '--test', file], {
      encoding: 'utf8', env, timeout: 30_000,
    });
    return {status: result.status, output: result.stdout + result.stderr};
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

test('an unmocked fetch to a real service fails its test even when the refusal is swallowed', () => {
  const result = runUnderSetup(`
    import test from 'node:test';
    test('forgot to mock fetch', async () => {
      try {
        await fetch('https://flexible-lapwing-141.convex.site/api/time-tracking/v1', {method: 'POST'});
      } catch {}
    });
  `);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Unmocked network fetch: https:\/\/flexible-lapwing-141\.convex\.site/);
});

test('loopback emulators stay reachable and a t.mock.method fetch still answers', () => {
  const result = runUnderSetup(`
    import assert from 'node:assert/strict';
    import test from 'node:test';
    test('loopback is not refused by the guard', async () => {
      const error = await fetch('http://127.0.0.1:1/').then(() => null, (failure) => failure);
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /Network access is disabled/);
    });
    test('mocked', async (t) => {
      t.mock.method(globalThis, 'fetch', async () => new Response('mocked'));
      assert.equal(await (await fetch('https://api.track.toggl.com/api/v9/me')).text(), 'mocked');
    });
  `);
  assert.equal(result.status, 0, result.output);
});

test('an unmocked fetch outside any test fails the run', () => {
  const result = runUnderSetup(`
    import test from 'node:test';
    test('passes', () => {});
    test.after(async () => {
      try {
        await fetch('https://api.track.toggl.com/api/v9/me');
      } catch {}
    });
  `);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Unmocked network fetch: https:\/\/api\.track\.toggl\.com/);
});

// A test that leaves a promise pending while a handle keeps the process
// alive (a timer, a listener) never ends without a timeout: the run would
// hang instead of failing. With process isolation node applies the timeout
// to each test file's whole process, so it must exceed the slowest file
// (2026-12-11: 7.4 s unit, 12.8 s emulator, 1.1 s Functions).
test('every node --test script fails a hung test instead of waiting for it forever', async () => {
  const scripts = await Promise.all(['../package.json', '../functions/package.json'].map(async (path) =>
    Object.entries((JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8')) as {scripts: Record<string, string>}).scripts)));
  const runs = scripts.flat().flatMap(([name, script]) =>
    [...script.matchAll(/--test(?![-\w])(?<rest>[^&"]*)/g)].map((match) => ({name, timeout: /^ --test-timeout=(\d+) /.exec(match.groups?.rest ?? '')?.[1]})));
  assert.ok(runs.length >= 10, String(runs.length));
  for (const {name, timeout} of runs) {
    assert.ok(timeout !== undefined, `${name} runs node --test without --test-timeout`);
    assert.ok(Number(timeout) >= 60_000, `${name}: --test-timeout=${timeout}`);
  }

  const directory = mkdtempSync(join(tmpdir(), 'test-timeout-'));
  try {
    const file = join(directory, 'hang.test.mjs');
    writeFileSync(file, `
      import test from 'node:test';
      test('waits for a promise nothing settles', async () => {
        setInterval(() => {}, 1_000);
        await new Promise(() => {});
      });
    `);
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const result = spawnSync(process.execPath, ['--import', setupPath, '--test', '--test-timeout=1000', file], {
      encoding: 'utf8', env, timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /test timed out after 1000ms/);
    assert.ok(Date.now() - started < 20_000);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

// Root scripts reach Toggl or Threeggle only against an explicit production
// target. The token migration's --rotate calls real Toggl; against the
// emulator (which may hold a production snapshot) it would rotate the
// owner's real token, so it refuses before connecting anywhere.
test('the token migration refuses --rotate against the emulator', () => {
  const script = fileURLToPath(new URL('../scripts/migrations/migrate-toggl-tokens.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', setupPath, script, '--apply', '--rotate'], {
    encoding: 'utf8', env: process.env, timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--rotate calls real Toggl; it needs --prod/);
});
