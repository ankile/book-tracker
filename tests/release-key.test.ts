import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

import {finalRelease, releaseOf, stagedRelease, withRelease} from '../cloudflare/release-key.ts';
import {ORIGIN, RELEASE_HEADER} from '../cloudflare/worker.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

async function strippedWorker(): Promise<string> {
  return stripTypeScriptTypes(await readFile('cloudflare/worker.ts', 'utf8'), {mode: 'strip'});
}

test('a release key is the full commit, staged or final', () => {
  assert.equal(finalRelease(COMMIT), COMMIT);
  assert.equal(stagedRelease(COMMIT), `${COMMIT}-staged`);
  for (const bad of ['', COMMIT.slice(0, 12), COMMIT.toUpperCase(), `${COMMIT}\n`, `${COMMIT}0`]) {
    assert.throws(() => finalRelease(bad), /not a full commit hash/, JSON.stringify(bad));
    assert.throws(() => stagedRelease(bad), /not a full commit hash/, JSON.stringify(bad));
  }
});

test('the release key is rewritten in the one RELEASE declaration and nowhere else', async () => {
  const source = await strippedWorker();
  assert.equal(releaseOf(source), 'unreleased');
  const staged = withRelease(source, stagedRelease(COMMIT));
  assert.equal(releaseOf(staged), stagedRelease(COMMIT));
  assert.equal(releaseOf(withRelease(staged, COMMIT)), COMMIT);
  // Only the declaration line changes.
  const changed = source.split('\n').filter((line, index) => line !== staged.split('\n')[index]);
  assert.deepEqual(changed, [source.split('\n').find((line) => line.startsWith('export const RELEASE '))]);

  assert.throws(() => withRelease(source, "x';alert(1);'"), /unsafe release key/);
  assert.throws(() => releaseOf('const x = 1;'), /exactly once[\s\S]*found 0/);
  assert.throws(() => withRelease(`${source}\nexport const RELEASE = 'again';\n`, COMMIT), /found 2/);
});

// What Pages runs: the assembly's _worker.js, imported as a module.
test('the assembled worker reads the renderer through its written-in key and stamps it on the response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'assembled-worker-'));
  const realFetch = globalThis.fetch;
  try {
    const file = join(dir, '_worker.mjs');
    await writeFile(file, withRelease(await strippedWorker(), stagedRelease(COMMIT)));
    const assembled = (await import(pathToFileURL(file).href)) as {default: {fetch(request: Request, env: unknown): Promise<Response>}};
    const upstream: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      upstream.push(String(input));
      return new Response('<html>profile</html>', {status: 200, headers: {'Content-Type': 'text/html'}});
    }) as typeof fetch;
    for (const path of ['/profiles/ada?release=mine', '/sitemap.xml']) {
      const response = await assembled.default.fetch(new Request(`https://book.ankile.com${path}`), {});
      assert.equal(response.headers.get(RELEASE_HEADER), stagedRelease(COMMIT));
    }
    assert.deepEqual(upstream, [
      `${ORIGIN}/profiles/ada?release=${COMMIT}-staged`,
      `${ORIGIN}/sitemap.xml?release=${COMMIT}-staged`,
    ]);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, {recursive: true, force: true});
  }
});

test('the assembly writes HEAD\'s staged key into the worker', async () => {
  const assemble = await readFile('cloudflare/assemble.ts', 'utf8');
  assert.match(assemble, /const release = stagedRelease\(execFileSync\('git', \['rev-parse', 'HEAD'\]/);
  assert.ok(assemble.includes("withRelease(stripTypeScriptTypes(workerSource, {mode: 'strip'}), release)"));
});

// pages:activate, in a scratch repository holding the committed script.
test('activation switches only HEAD\'s staged worker to the final key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pages-activate-'));
  try {
    await mkdir(join(dir, 'cloudflare'));
    await mkdir(join(dir, '.pages-dist'));
    for (const file of ['cloudflare/activate.ts', 'cloudflare/release-key.ts']) await copyFile(file, join(dir, file));
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'}).trim();
    git('init', '-q');
    git('add', 'cloudflare');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'activate');
    const head = git('rev-parse', 'HEAD');
    const workerFile = join(dir, '.pages-dist/_worker.js');
    const activate = () => {
      try {
        return {ok: true, out: execFileSync(process.execPath, ['cloudflare/activate.ts'], {cwd: dir, encoding: 'utf8', stdio: 'pipe'})};
      } catch (error) {
        return {ok: false, out: String((error as {stderr: string}).stderr)};
      }
    };
    const source = await strippedWorker();

    await writeFile(workerFile, withRelease(source, stagedRelease(head)));
    const activated = activate();
    assert.equal(activated.ok, true, activated.out);
    assert.match(activated.out, new RegExp(`${head}-staged -> ${head}`));
    const after = await readFile(workerFile, 'utf8');
    assert.equal(releaseOf(after), head);
    assert.equal(after, withRelease(source, head));

    // Already active, assembled from another commit, or never assembled
    // with a key: refused, the file untouched.
    for (const release of [head, stagedRelease(COMMIT), 'unreleased']) {
      await writeFile(workerFile, withRelease(source, release));
      const refused = activate();
      assert.equal(refused.ok, false, release);
      assert.match(refused.out, new RegExp(`carries release ${release}, not HEAD's staged ${head}-staged`));
      assert.equal(releaseOf(await readFile(workerFile, 'utf8')), release);
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
