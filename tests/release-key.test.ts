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
// The live edge is a fake loaded before the script (FAKE_EDGE_RELEASE: the
// worker release it serves through and renders for). Each path's first
// read misses and stores the entry; later ones hit it (Age 0). With
// FAKE_EDGE_AGED, the first two reads of each path hit an entry another
// reader stored 299 s earlier, which expires as activation reads it.
const FAKE_EDGE = `
const release = process.env.FAKE_EDGE_RELEASE;
const aged = process.env.FAKE_EDGE_AGED === '1';
const reads = new Map();
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.origin !== 'https://book.ankile.com') throw new Error('unexpected request ' + url);
  const read = (reads.get(url.pathname) ?? 0) + 1;
  reads.set(url.pathname, read);
  process.stderr.write('edge read ' + url.pathname + '\\n');
  const body = url.pathname === '/sitemap.xml'
    ? '<urlset><url><loc>https://book.ankile.com/profiles/ada</loc></url></urlset>'
    : '<html></html>';
  const headers = {'X-Release': release, 'X-Rendered-For-Release': release};
  if (aged && read <= 2) headers.age = '299';
  else if (read > (aged ? 3 : 1)) headers.age = '0';
  return new Response(body, {headers});
};
`;

test('activation switches only HEAD\'s staged worker to the final key, and only while the live edge serves it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pages-activate-'));
  try {
    await mkdir(join(dir, 'cloudflare'));
    await mkdir(join(dir, '.pages-dist'));
    for (const file of ['cloudflare/activate.ts', 'cloudflare/release-key.ts', 'cloudflare/worker.ts', 'release-check.ts', '.gitignore']) {
      await copyFile(file, join(dir, file));
    }
    await writeFile(join(dir, 'fake-edge.mjs'), FAKE_EDGE);
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'}).trim();
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'activate');
    const head = git('rev-parse', 'HEAD');
    const workerFile = join(dir, '.pages-dist/_worker.js');
    const primingFile = join(dir, '.release-priming.json');
    const activate = (edgeRelease: string, aged = false) => {
      try {
        const out = execFileSync(process.execPath, ['--import', './fake-edge.mjs', 'cloudflare/activate.ts'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: 'pipe',
          env: {...process.env, FAKE_EDGE_RELEASE: edgeRelease, FAKE_EDGE_AGED: aged ? '1' : '0'},
        });
        return {ok: true, out};
      } catch (error) {
        return {ok: false, out: String((error as {stderr: string}).stderr)};
      }
    };
    const source = await strippedWorker();

    // The live edge serves another release (shipped since this one's
    // pages:deploy), or this one already active: refused, nothing written.
    await writeFile(workerFile, withRelease(source, stagedRelease(head)));
    for (const live of [stagedRelease(COMMIT), COMMIT, head]) {
      const refused = activate(live);
      assert.equal(refused.ok, false, live);
      assert.match(refused.out, new RegExp(`activation refused:\\n- the live edge serves /sitemap\\.xml through worker release ${live}, not this release's staged ${head}-staged`));
      assert.equal(releaseOf(await readFile(workerFile, 'utf8')), stagedRelease(head));
      await assert.rejects(readFile(primingFile, 'utf8'), {code: 'ENOENT'});
    }

    // The staged entries the edge holds expire as activation reads them:
    // it waits until every entry it read has gone (a second at most, plus
    // the five-second slack) and primes fresh ones.
    const started = Date.now();
    const activated = activate(stagedRelease(head), true);
    assert.equal(activated.ok, true, activated.out);
    assert.match(
      activated.out,
      /last only 0 s more, under the 180 s `npm run release:verify` needs; waiting [56] s for every entry read to expire and priming again/,
    );
    assert.ok(Date.now() - started >= 5_000, String(Date.now() - started));
    assert.match(activated.out, new RegExp(`${head}-staged -> ${head}`));
    const after = await readFile(workerFile, 'utf8');
    assert.equal(releaseOf(after), head);
    assert.equal(after, withRelease(source, head));
    // What release:verify reads: the primed profile and how long the
    // staged entries stay, at most the edge TTL from the fresh priming
    // reads after the wait (less the second an Age 0 hit may already be
    // old), not from the expiring entries.
    const priming = JSON.parse(await readFile(primingFile, 'utf8')) as {release: string; profilePath: string; primedUntil: number};
    assert.equal(priming.release, head);
    assert.equal(priming.profilePath, '/profiles/ada');
    assert.ok(priming.primedUntil >= started + 5_000 - 1_000 + 300_000 && priming.primedUntil <= Date.now() + 300_000, String(priming.primedUntil));
    // Not published: outside the upload directory, and ignored by git.
    assert.equal(git('status', '--porcelain'), '');

    // The upload after a switch failed: the worker file carries the final
    // key while the live edge still serves the staged one. A rerun primes
    // again and leaves the worker for the upload.
    await rm(primingFile);
    const resumed = activate(stagedRelease(head));
    assert.equal(resumed.ok, true, resumed.out);
    assert.match(resumed.out, new RegExp(`worker release ${head} -> ${head}`));
    assert.equal(await readFile(workerFile, 'utf8'), withRelease(source, head));
    assert.equal((JSON.parse(await readFile(primingFile, 'utf8')) as {release: string}).release, head);
    // But not once the final worker is live: already active.
    await rm(primingFile);
    const active = activate(head);
    assert.equal(active.ok, false);
    assert.match(active.out, /this release is already active/);
    await assert.rejects(readFile(primingFile, 'utf8'), {code: 'ENOENT'});

    // Assembled from another commit, or never assembled with a key:
    // refused before the edge is read, the file untouched.
    for (const release of [stagedRelease(COMMIT), COMMIT, 'unreleased']) {
      await writeFile(workerFile, withRelease(source, release));
      const refused = activate(stagedRelease(head));
      assert.equal(refused.ok, false, release);
      assert.match(refused.out, new RegExp(`carries release ${release}, neither HEAD's staged ${head}-staged nor its final ${head}`));
      assert.doesNotMatch(refused.out, /edge read/);
      assert.equal(releaseOf(await readFile(workerFile, 'utf8')), release);
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
