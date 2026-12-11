import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {RELEASE_HEADER, RENDERED_FOR_RELEASE_HEADER} from '../cloudflare/worker.ts';
import {
  EXPIRY_SLACK_MS,
  immutableAssetPaths,
  MIN_PRIMED_MS,
  primeForActivation,
  PRIME_ATTEMPTS,
  primeStagedRelease,
  PROPAGATION_TIMEOUT_MS,
  releaseTreeProblems,
  RENDERED_EDGE_TTL_MS,
  sitemapProfilePaths,
  threeggleEnvProblems,
  verifyRelease,
  type Priming,
  type ReleaseClock,
} from '../release-check.ts';

const endpoints = {site: 'https://site.test', origin: 'https://origin.test'};
// HEAD's final worker release key.
const RELEASE = 'a'.repeat(40);

function shellFor(entry: string): string {
  return `<!DOCTYPE html><html><head>
    <link rel="modulepreload" href="/_app/immutable/entry/start.${entry}.js">
    <link rel="modulepreload" href="/_app/immutable/entry/app.${entry}.js">
    <link rel="stylesheet" href="/_app/immutable/assets/0.${entry}.css">
    <script type="module">import("/_app/immutable/entry/start.${entry}.js")</script>
  </head><body></body></html>`;
}

const SITEMAP = `<?xml version="1.0"?><urlset><url><loc>https://site.test/profiles/lars</loc></url></urlset>`;

type Reply = {status: number; type: string; body: string};

const given = (value: string | null | undefined) => value === undefined ? RELEASE : value;

// A site as Cloudflare Pages behaves: known bundle paths are assets, every
// other path is the SPA shell with 200 text/html.
function fakeFetch(parts: {
  sitemap?: Reply;
  rendered: Reply;
  // The worker's edge copy of the profile; defaults to what the renderer
  // serves (a fresh edge entry).
  edge?: Reply;
  // The X-Release the live worker stamps on the profile and the sitemap.
  edgeRelease?: string | null;
  sitemapRelease?: string | null;
  // The X-Rendered-For-Release the renderer echoed into the edge's cached
  // profile and sitemap; defaults to HEAD's final key.
  edgeRenderedFor?: string | null;
  sitemapRenderedFor?: string | null;
  // Pages propagation: the first this many edge reads of each rendered
  // path still come through the staged worker.
  stagedReads?: number;
  siteIndex: string;
  siteAssets: string[];
}): typeof fetch & {requests: string[]} {
  const requests: string[] = [];
  const edgeReads = new Map<string, number>();
  const edgeRelease = (path: string, value: string | null | undefined): string | null => {
    const read = (edgeReads.get(path) ?? 0) + 1;
    edgeReads.set(path, read);
    return read <= (parts.stagedReads ?? 0) ? `${RELEASE}-staged` : given(value);
  };
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    const reply = (r: Reply, release: string | null = null, renderedFor: string | null = null) => new Response(r.body, {
      status: r.status,
      headers: {
        'content-type': r.type,
        ...(release === null ? {} : {[RELEASE_HEADER]: release}),
        ...(renderedFor === null ? {} : {[RENDERED_FOR_RELEASE_HEADER]: renderedFor}),
      },
    });
    const sitemap = parts.sitemap ?? {status: 200, type: 'application/xml', body: SITEMAP};
    if (url === `${endpoints.origin}/sitemap.xml`) return reply(sitemap);
    if (url === `${endpoints.origin}/profiles/lars`) return reply(parts.rendered);
    if (url === `${endpoints.site}/profiles/lars`) {
      return reply(parts.edge ?? parts.rendered, edgeRelease('/profiles/lars', parts.edgeRelease), given(parts.edgeRenderedFor));
    }
    if (url === `${endpoints.site}/sitemap.xml`) {
      return reply(sitemap, edgeRelease('/sitemap.xml', parts.sitemapRelease), given(parts.sitemapRenderedFor));
    }
    if (url.startsWith(`${endpoints.site}/`)) {
      const path = url.slice(endpoints.site.length);
      if (parts.siteAssets.includes(path)) {
        return reply({status: 200, type: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: ''});
      }
      return reply({status: 200, type: 'text/html; charset=utf-8', body: parts.siteIndex});
    }
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch & {requests: string[]};
  impl.requests = requests;
  return impl;
}

const T0 = Date.UTC(2026, 11, 11, 12);

// A clock that moves only when the code under test sleeps, or when a test
// moves it.
function fakeClock(start: number = T0): ReleaseClock & {at: number} {
  const clock = {
    at: start,
    now: () => clock.at,
    sleep: async (ms: number) => { clock.at += ms; },
  };
  return clock;
}

// What pages:activate recorded just before T0.
const PRIMED: Priming = {release: RELEASE, profilePath: '/profiles/lars', primedUntil: T0 + RENDERED_EDGE_TTL_MS - 1_000};

function verify(fetchImpl: typeof fetch, shell: string, priming: Priming = PRIMED, clock: ReleaseClock = fakeClock()): Promise<string[]> {
  return verifyRelease(fetchImpl, shell, RELEASE, priming, endpoints, clock);
}

test('immutableAssetPaths lists every bundle reference once, sorted', () => {
  assert.deepEqual(immutableAssetPaths(shellFor('A1')), [
    '/_app/immutable/assets/0.A1.css',
    '/_app/immutable/entry/app.A1.js',
    '/_app/immutable/entry/start.A1.js',
  ]);
  assert.deepEqual(immutableAssetPaths('<html></html>'), []);
});

test('sitemapProfilePaths keeps profile paths only', () => {
  const xml = `<urlset><url><loc>https://site.test/</loc></url>${SITEMAP}<url><loc>https://site.test/profiles/ann</loc></url></urlset>`;
  assert.deepEqual(sitemapProfilePaths(xml), ['/profiles/lars', '/profiles/ann']);
});

test('a consistent release has no problems and reads the profile from both the renderer and the edge', async () => {
  const shell = shellFor('A1');
  const fetchImpl = fakeFetch({
    rendered: {status: 200, type: 'text/html', body: shell},
    siteIndex: shell,
    siteAssets: immutableAssetPaths(shell),
  });
  assert.deepEqual(await verify(fetchImpl, shell), []);
  assert.ok(fetchImpl.requests.includes(`GET ${endpoints.origin}/profiles/lars`));
  assert.ok(fetchImpl.requests.includes(`GET ${endpoints.site}/profiles/lars`));
  assert.ok(fetchImpl.requests.includes(`GET ${endpoints.site}/sitemap.xml`));
  assert.ok(fetchImpl.requests.includes(`HEAD ${endpoints.site}/_app/immutable/entry/app.A1.js`));
});

test('the 2026-09-21 state fails: renderer references entries the site answers with the SPA shell', async () => {
  const current = shellFor('B2');
  const stale = shellFor('A1');
  const fetchImpl = fakeFetch({
    rendered: {status: 200, type: 'text/html', body: stale},
    siteIndex: current,
    siteAssets: immutableAssetPaths(current),
  });
  const problems = await verify(fetchImpl, current);
  assert.match(problems[0], /renderer serves a shell that differs from functions\/assets\/profile-shell\.html/);
  const missing = problems.filter((p) => /the site answers 200 text\/html/.test(p));
  assert.equal(missing.length, 3, problems.join('\n'));
  assert.match(missing[0], /\/_app\/immutable\/assets\/0\.A1\.css/);
});

test('a site released from an older commit than HEAD fails', async () => {
  const head = shellFor('B2');
  const old = shellFor('A1');
  const fetchImpl = fakeFetch({
    rendered: {status: 200, type: 'text/html', body: head},
    siteIndex: old,
    siteAssets: immutableAssetPaths(old),
  });
  const problems = await verify(fetchImpl, head);
  assert.equal(problems.filter((p) => /site serves a bundle that differs/.test(p)).length, 1, problems.join('\n'));
  assert.equal(problems.filter((p) => /the site answers 200 text\/html/.test(p)).length, 3);
});

test('an asset the site cannot serve fails even when both shells agree', async () => {
  const shell = shellFor('A1');
  const fetchImpl = fakeFetch({
    rendered: {status: 200, type: 'text/html', body: shell},
    siteIndex: shell,
    siteAssets: immutableAssetPaths(shell).filter((p) => !p.endsWith('app.A1.js')),
  });
  const problems = await verify(fetchImpl, shell);
  assert.deepEqual(
    problems.map((p) => p.split(' — ')[0]),
    ['renderer references /_app/immutable/entry/app.A1.js but the site answers 200 text/html; charset=utf-8'],
  );
});

test('a renderer that cannot answer is reported instead of passing vacuously', async () => {
  const shell = shellFor('A1');
  const assets = immutableAssetPaths(shell);
  assert.deepEqual(
    await verify(fakeFetch({rendered: {status: 503, type: 'text/plain', body: ''}, siteIndex: shell, siteAssets: assets}), shell),
    ['renderer answered 503 for /profiles/lars'],
  );
});

test('verification reads the profile pages:activate primed, for HEAD only', async () => {
  const shell = shellFor('A1');
  const parts = {rendered: {status: 200, type: 'text/html', body: shell}, siteIndex: shell, siteAssets: immutableAssetPaths(shell)};
  const fetchImpl = fakeFetch(parts);
  // The renderer's sitemap is not consulted: the primed profile is read.
  assert.deepEqual(await verify(fetchImpl, shell), []);
  assert.ok(!fetchImpl.requests.includes(`GET ${endpoints.origin}/sitemap.xml`));
  await assert.rejects(verify(fakeFetch(parts), shell, {...PRIMED, profilePath: '/profiles/ann'}), /unexpected request https:\/\/origin\.test\/profiles\/ann/);
  // Primed for another commit's activation.
  assert.deepEqual(await verify(fakeFetch(parts), shell, {...PRIMED, release: 'b'.repeat(40)}), [
    `pages:activate primed release ${'b'.repeat(40)}, not HEAD's ${RELEASE}; run \`npm run pages:activate\` from this commit`,
  ]);
});

// The edge keys rendered responses by the worker's release
// (cloudflare/release-key.ts); a render cached under this release's key
// before the backend deploy finished would still reference the old bundle.
test('an edge serving a profile that references the previous bundle fails', async () => {
  const head = shellFor('B2');
  const parts = {
    rendered: {status: 200, type: 'text/html', body: head},
    siteIndex: head,
    siteAssets: immutableAssetPaths(head),
  };
  const problems = await verify(fakeFetch({...parts, edge: {status: 200, type: 'text/html', body: shellFor('A1')}}), head);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /the edge serves a cached \/profiles\/lars whose shell differs from HEAD[\s\S]*cached before the backend deploy/);
  assert.deepEqual(
    await verify(fakeFetch({...parts, edge: {status: 503, type: 'text/plain', body: ''}}), head),
    ['site answered 503 for /profiles/lars'],
  );
});

test('the edge must read the profile and the sitemap through HEAD\'s final release key', async () => {
  const head = shellFor('B2');
  const parts = {
    rendered: {status: 200, type: 'text/html', body: head},
    siteIndex: head,
    siteAssets: immutableAssetPaths(head),
  };
  // Stopped between deploy:backend and pages:activate.
  const staged = await verify(fakeFetch({...parts, edgeRelease: `${RELEASE}-staged`, sitemapRelease: `${RELEASE}-staged`}), head);
  assert.equal(staged.length, 2, staged.join('\n'));
  assert.match(staged[0], new RegExp(
    `the edge serves /profiles/lars through worker release ${RELEASE}-staged, not HEAD's ${RELEASE}, 60 s after verification started — ` +
      'the release stopped before `npm run pages:activate`',
  ));
  assert.match(staged[1], /the edge serves \/sitemap\.xml through worker release/);
  // Another commit's worker, or one from before release keys.
  const other = await verify(fakeFetch({...parts, edgeRelease: 'b'.repeat(40)}), head);
  assert.deepEqual(other.map((p) => p.split(' — ')[1]), ['the site was not deployed from this commit']);
  const none = await verify(fakeFetch({...parts, sitemapRelease: null}), head);
  assert.equal(none.length, 1, none.join('\n'));
  assert.match(none[0], /the edge serves \/sitemap\.xml through worker release \(none\)/);
});

// X-Release is stamped by the worker after the cache lookup; the
// renderer's echo is cached with the body, so only it shows which key the
// edge actually stored a response under.
test('the edge must serve a profile and a sitemap rendered for HEAD\'s final release key', async () => {
  const head = shellFor('B2');
  const parts = {
    rendered: {status: 200, type: 'text/html', body: head},
    siteIndex: head,
    siteAssets: immutableAssetPaths(head),
  };
  // An edge cache that ignores the upstream query: the live worker reads
  // through the final key but gets the render cached during the staged
  // phase (same shell: only the echo tells them apart).
  const ignored = await verify(fakeFetch({...parts, edgeRenderedFor: `${RELEASE}-staged`, sitemapRenderedFor: `${RELEASE}-staged`}), head);
  assert.equal(ignored.length, 2, ignored.join('\n'));
  assert.equal(
    ignored[0],
    `the edge serves /profiles/lars rendered for release ${RELEASE}-staged, not HEAD's ${RELEASE} — ` +
      'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases',
  );
  assert.match(ignored[1], new RegExp(`^the edge serves /sitemap\\.xml rendered for release ${RELEASE}-staged, not HEAD's`));
  // The sitemap is checked on its own.
  const sitemapOnly = await verify(fakeFetch({...parts, sitemapRenderedFor: 'b'.repeat(40)}), head);
  assert.equal(sitemapOnly.length, 1, sitemapOnly.join('\n'));
  assert.match(sitemapOnly[0], /^the edge serves \/sitemap\.xml rendered for release b{40}, not HEAD's/);
  // A renderer that does not echo (deployed from before the echo, or not
  // from this commit) cannot prove anything and fails.
  const silent = await verify(fakeFetch({...parts, edgeRenderedFor: null}), head);
  assert.deepEqual(silent, [
    `the edge serves /profiles/lars rendered for release (none), not HEAD's ${RELEASE} — ` +
      'the renderer does not echo the release it was asked for; the backend was not deployed from this commit',
  ]);
});

test('a release ships only a clean tree: staged, unstaged and untracked changes all refuse', () => {
  assert.deepEqual(releaseTreeProblems(''), []);
  for (const porcelain of ['M  src/app.html\n', ' M src/app.html\n', '?? scratch.ts\n', 'A  new.ts\n?? other.ts\n']) {
    const problems = releaseTreeProblems(porcelain);
    assert.equal(problems.length, 1, porcelain);
    assert.match(problems[0], /uncommitted changes/);
    assert.ok(problems[0].includes(porcelain.split('\n')[0]), problems[0]);
  }
});

test('a shipped Functions dotenv file may not configure Threeggle at all', () => {
  const name = 'functions/.env.project';
  // No file, or a file without Threeggle settings: the code default applies.
  assert.deepEqual(threeggleEnvProblems(null, name), []);
  assert.deepEqual(threeggleEnvProblems('# comment\n\nOTHER=1\n', name), []);
  // Any endpoint is refused, a plausible public one included: the
  // production endpoint changes only in a reviewed commit.
  for (const url of [
    'https://example-123.convex.site/api/time-tracking/v1',
    '"https://example-123.convex.site/api/time-tracking/v1"',
    'http://127.0.0.1:3321/api/time-tracking/v1',
    '',
  ]) {
    assert.match(
      threeggleEnvProblems(`OTHER=1\nTHREEGGLE_API_URL=${url}\n`, name).join(),
      /functions\/\.env\.project sets THREEGGLE_API_URL; production uses THREEGGLE_PRODUCTION_URL/,
      url,
    );
  }
  assert.deepEqual(
    threeggleEnvProblems(' THREEGGLE_LOCAL_MODE = isolated\nTHREEGGLE_API_URL=https://example-123.convex.site/api/time-tracking/v1\n', name).length,
    2,
  );
  assert.match(threeggleEnvProblems('THREEGGLE_LOCAL_MODE=isolated\n', name).join(), /sets THREEGGLE_LOCAL_MODE/);
  assert.match(threeggleEnvProblems('just text\n', name).join(), /not KEY=VALUE/);
});

// The guard as `npm run release` runs it, in a scratch repository holding
// the committed guard: ignored Functions dotenv files still ship with
// `firebase deploy`, so the guard reads them. No Cloudflare token is needed.
test('the release guard reads ignored Functions dotenv files and needs no Cloudflare token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'release-guard-'));
  try {
    await mkdir(join(dir, 'cloudflare'));
    await mkdir(join(dir, 'functions'));
    for (const file of ['release-guard.ts', 'release-check.ts', 'cloudflare/worker.ts', '.firebaserc', '.gitignore']) {
      await copyFile(file, join(dir, file));
    }
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'});
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'guard');
    const guard = () => {
      const env = {...process.env};
      delete env.CLOUDFLARE_API_TOKEN;
      try {
        return {ok: true, out: execFileSync(process.execPath, ['release-guard.ts'], {cwd: dir, env, encoding: 'utf8', stdio: 'pipe'})};
      } catch (error) {
        return {ok: false, out: String((error as {stderr: string}).stderr)};
      }
    };
    assert.equal(guard().ok, true);

    const project = (JSON.parse(await readFile('.firebaserc', 'utf8')) as {projects: {default: string}}).projects.default;
    // A project file without Threeggle settings keeps deploying.
    await writeFile(join(dir, `functions/.env.${project}`), 'OTHER=1\n');
    assert.equal(guard().ok, true);
    for (const name of ['functions/.env', `functions/.env.${project}`, 'functions/.env.default']) {
      await writeFile(join(dir, name), 'THREEGGLE_LOCAL_MODE=isolated\n');
      const refused = guard();
      assert.equal(refused.ok, false, name);
      assert.ok(refused.out.includes(`${name} sets THREEGGLE_LOCAL_MODE`), refused.out);
      await rm(join(dir, name));
    }
    // Any endpoint override is refused, a plausible public one included.
    await writeFile(join(dir, 'functions/.env'), 'THREEGGLE_API_URL=https://example-123.convex.site/api/time-tracking/v1\n');
    assert.match(guard().out, /functions\/\.env sets THREEGGLE_API_URL; production uses THREEGGLE_PRODUCTION_URL/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Functions dotenv files stay out of git; Threeggle production is a code default', async () => {
  const project = (JSON.parse(await readFile('.firebaserc', 'utf8')) as {projects: {default: string}}).projects.default;
  const names = ['functions/.env', `functions/.env.${project}`, 'functions/.env.default', 'functions/.env.local', '.env', '.env.local'];
  // --no-index: judge the ignore rules alone, whatever the index holds.
  const ignored = execFileSync('git', ['check-ignore', '--no-index', ...names], {encoding: 'utf8'}).trim().split('\n');
  assert.deepEqual(ignored, names);
  assert.equal(execFileSync('git', ['ls-files', '--', 'functions/.env*', '.env*'], {encoding: 'utf8'}).trim(), '');
  const transport = await readFile('functions/src/threeggleTransport.ts', 'utf8');
  const url = /THREEGGLE_PRODUCTION_URL =\s*"([^"]+)"/.exec(transport)?.[1];
  assert.ok(url !== undefined, 'threeggleTransport.ts names the production endpoint');
  assert.match(url, /^https:\/\/[a-z0-9-]+\.convex\.site\/api\/time-tracking\/v1$/);
});

// Right after pages:activate's upload the edge may still run the staged
// worker for a moment.
test('verification waits up to a minute for the activated worker, then checks', async () => {
  const head = shellFor('B2');
  const parts = {rendered: {status: 200, type: 'text/html', body: head}, siteIndex: head, siteAssets: immutableAssetPaths(head)};
  const clock = fakeClock();
  const fetchImpl = fakeFetch({...parts, stagedReads: 3});
  assert.deepEqual(await verify(fetchImpl, head, PRIMED, clock), []);
  assert.equal(clock.at - T0, 15_000);
  assert.equal(fetchImpl.requests.filter((request) => request === `GET ${endpoints.site}/profiles/lars`).length, 4);

  // Still staged after a minute: reported, after 13 reads.
  const stuck = fakeClock();
  const stuckFetch = fakeFetch({...parts, stagedReads: 1_000});
  const problems = await verify(stuckFetch, head, PRIMED, stuck);
  assert.equal(stuck.at - T0, PROPAGATION_TIMEOUT_MS);
  assert.equal(stuckFetch.requests.filter((request) => request === `GET ${endpoints.site}/sitemap.xml`).length, 13);
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.match(problems[0], /through worker release a{40}-staged, not HEAD's a{40}, 60 s after verification started/);
});

// The rendered-for echo proves the edge keeps releases apart only while
// the staged entries pages:activate primed are still cached: a
// query-blind cache would answer the final key with them. Later, a
// query-blind cache misses and the renderer echoes the final key anyway.
test('verification fails when it reads the edge after the primed staged entries expired', async () => {
  const head = shellFor('B2');
  const parts = {rendered: {status: 200, type: 'text/html', body: head}, siteIndex: head, siteAssets: immutableAssetPaths(head)};
  const late = await verify(fakeFetch(parts), head, {...PRIMED, primedUntil: T0});
  assert.equal(late.length, 2, late.join('\n'));
  assert.match(late[0], /^the edge served \/profiles\/lars at 2026-12-11T12:00:00\.000Z, after the staged entries `pages:activate` primed expired \(2026-12-11T12:00:00\.000Z\)/);
  assert.match(late[1], /^the edge served \/sitemap\.xml at/);
  assert.match(late[0], /Run `npm run release` again from this commit/);
  assert.deepEqual(await verify(fakeFetch(parts), head, {...PRIMED, primedUntil: T0 + 1}), []);
  // Propagation waits count against the window too.
  const waited = await verify(fakeFetch({...parts, stagedReads: 3}), head, {...PRIMED, primedUntil: T0 + 10_000});
  assert.equal(waited.length, 2, waited.join('\n'));
  assert.match(waited[0], /at 2026-12-11T12:00:15\.000Z, after the staged entries/);
});

const STAGED = `${RELEASE}-staged`;

// The live edge as pages:activate reads it: each rendered path answers
// with the given worker release, rendered-for echo and Age, read by read
// (null: no Age header, a miss). By default each path's first read misses
// and stores the entry, and its second hits it (Age 0), as on this edge.
function liveEdge(answers: {
  release?: string | null;
  renderedFor?: string | null;
  ages?: Array<number | null>;
  // The profile's own Ages, when they differ from the sitemap's.
  profileAges?: Array<number | null>;
  status?: number;
  sitemap?: string;
}, clock?: {at: number}): typeof fetch & {requests: string[]} {
  const requests: string[] = [];
  const reads = new Map<string, number>();
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (clock !== undefined) clock.at += 100;
    const path = url.slice(endpoints.site.length);
    if (path !== '/sitemap.xml' && path !== '/profiles/lars') throw new Error(`unexpected request ${url}`);
    const read = reads.get(path) ?? 0;
    reads.set(path, read + 1);
    const headers: Record<string, string> = {};
    const release = answers.release === undefined ? STAGED : answers.release;
    const renderedFor = answers.renderedFor === undefined ? STAGED : answers.renderedFor;
    if (release !== null) headers[RELEASE_HEADER] = release;
    if (renderedFor !== null) headers[RENDERED_FOR_RELEASE_HEADER] = renderedFor;
    const ages = (path === '/profiles/lars' ? answers.profileAges : undefined) ?? answers.ages ?? [null, 0];
    const age = ages[read];
    if (age === undefined) throw new Error(`no Age scripted for read ${read + 1} of ${path}`);
    if (age !== null) headers.age = String(age);
    const body = path === '/sitemap.xml' ? answers.sitemap ?? SITEMAP : shellFor('B2');
    return new Response(body, {status: answers.status ?? 200, headers});
  }) as typeof fetch & {requests: string[]};
  impl.requests = requests;
  return impl;
}

test('activation primes the sitemap and its first profile through the staged worker, twice each', async () => {
  const clock = {at: T0};
  const fetchImpl = liveEdge({}, clock);
  const primed = await primeStagedRelease(fetchImpl, STAGED, endpoints.site, () => clock.at);
  // The sitemap's miss, sent at T0, stored its entry after T0; its hit,
  // sent 100 ms later with Age 0, may have found one stored up to a
  // second earlier (Age truncates): the earliest counts.
  // Every entry read is gone at the latest when the profile's hit, which
  // arrived at T0 + 400 with Age 0, expires.
  assert.deepEqual(primed, {
    problems: [],
    profilePath: '/profiles/lars',
    primedUntil: T0 + 100 - 1_000 + RENDERED_EDGE_TTL_MS,
    clearedBy: T0 + 400 + RENDERED_EDGE_TTL_MS,
    unproven: [],
  });
  assert.deepEqual(fetchImpl.requests, [
    `${endpoints.site}/sitemap.xml`,
    `${endpoints.site}/sitemap.xml`,
    `${endpoints.site}/profiles/lars`,
    `${endpoints.site}/profiles/lars`,
  ]);
  // An entry already cached (Age) expires sooner: the earliest counts.
  const aged = await primeStagedRelease(liveEdge({ages: [0, 40]}), STAGED, endpoints.site, () => T0);
  assert.equal(aged.primedUntil, T0 + RENDERED_EDGE_TTL_MS - 41_000);
  // The latest any of them can still be cached: the freshest entry read.
  assert.equal(aged.clearedBy, T0 + RENDERED_EDGE_TTL_MS);
  assert.equal((await primeStagedRelease(liveEdge({ages: [40, 40]}), STAGED, endpoints.site, () => T0)).clearedBy, T0 + RENDERED_EDGE_TTL_MS - 40_000);
  await assert.rejects(primeStagedRelease(liveEdge({ages: [-1]}), STAGED, endpoints.site, () => T0), /answered Age -1/);
  await assert.rejects(primeStagedRelease(liveEdge({ages: [null, 1.5]}), STAGED, endpoints.site, () => T0), /answered Age 1\.5/);
});

// On this edge a miss carries no Age header and a hit does (age: 0 right
// after the store). A second read without one, after a first that missed,
// was not served from the edge cache: nothing is primed, and verification
// would pass vacuously. (After a first read that hit, it is a short priming
// instead; see below.)
test('activation refuses when neither read of a path is an edge cache hit', async () => {
  const prime = async (answers: Parameters<typeof liveEdge>[0]) => primeStagedRelease(liveEdge(answers), STAGED, endpoints.site, () => T0);
  const uncached = await prime({ages: [null, null]});
  assert.deepEqual(uncached.problems, [
    `the edge did not cache /sitemap.xml: its second read through ${STAGED} carried no Age header, so it was ` +
      'not served from the edge cache and nothing is primed for `npm run release:verify` to prove against',
  ]);
  assert.equal(uncached.profilePath, null);
  // The profile's own second read counts too.
  const profile = await prime({profileAges: [null, null]});
  assert.equal(profile.problems.length, 1, profile.problems.join('\n'));
  assert.match(profile.problems[0], /^the edge did not cache \/profiles\/lars: its second read/);
  // A first read without Age is the miss that stores the entry.
  assert.deepEqual((await prime({ages: [null, 0]})).problems, []);
  assert.deepEqual((await prime({ages: [12, 12]})).problems, []);
});

// A crawler that read /sitemap.xml through the staged worker minutes
// before activation left an entry that expires soon after the switch,
// before release:verify reads the edge. Activation waits it out and primes
// a fresh one.
test('activation waits out a staged entry that would expire before verification, then primes again', async () => {
  const run = async (ages: Array<number | null>) => {
    const clock = fakeClock();
    const sleeps: number[] = [];
    const lines: string[] = [];
    const timed = {now: clock.now, sleep: async (ms: number) => { sleeps.push(ms); await clock.sleep(ms); }};
    const fetchImpl = liveEdge({ages});
    const primed = await primeForActivation(fetchImpl, STAGED, endpoints.site, timed, (line) => lines.push(line));
    return {primed, sleeps, lines, reads: fetchImpl.requests.length, clock};
  };

  // Fresh entries: no wait.
  const fresh = await run([null, 0]);
  assert.deepEqual(fresh.sleeps, []);
  assert.deepEqual(fresh.primed, {
    problems: [],
    profilePath: '/profiles/lars',
    primedUntil: T0 - 1_000 + RENDERED_EDGE_TTL_MS,
    clearedBy: T0 + RENDERED_EDGE_TTL_MS,
    unproven: [],
  });

  // The boundary: an entry 119 s old lasts the three minutes; one a
  // second older does not.
  assert.equal(RENDERED_EDGE_TTL_MS - 120_000, MIN_PRIMED_MS);
  assert.deepEqual((await run([119, 119])).sleeps, []);
  const short = await run([120, 120, null, 0]);
  // It waits until every entry read is gone: at most 120 s old, so 180 s.
  assert.deepEqual(short.sleeps, [MIN_PRIMED_MS + EXPIRY_SLACK_MS]);
  assert.equal(short.reads, 8);
  assert.deepEqual(short.lines, [
    'the staged entries primed for /sitemap.xml and /profiles/lars last only 179 s more, under the 180 s ' +
      '`npm run release:verify` needs; waiting 185 s for every entry read to expire and priming again',
  ]);
  assert.deepEqual(short.primed, {
    problems: [],
    profilePath: '/profiles/lars',
    primedUntil: short.clock.at - 1_000 + RENDERED_EDGE_TTL_MS,
    clearedBy: short.clock.at + RENDERED_EDGE_TTL_MS,
    unproven: [],
  });

  // 4m50s old: ten seconds left, then fresh.
  const stale = await run([290, 290, null, 0]);
  assert.deepEqual(stale.sleeps, [10_000 + EXPIRY_SLACK_MS]);
  assert.deepEqual(stale.primed.problems, []);
  assert.ok(stale.primed.primedUntil - stale.clock.at >= MIN_PRIMED_MS);

  // Never fresh: refused after PRIME_ATTEMPTS primings.
  const stuck = await run(Array(2 * PRIME_ATTEMPTS).fill(290));
  assert.equal(stuck.sleeps.length, PRIME_ATTEMPTS - 1);
  assert.equal(stuck.reads, 4 * PRIME_ATTEMPTS);
  assert.deepEqual(stuck.primed.problems, [
    `after ${PRIME_ATTEMPTS} attempts the staged entries primed for /sitemap.xml and /profiles/lars last only 9 s more, ` +
      'under the 180 s `npm run release:verify` needs; run `npm run pages:activate && npm run release:verify` again',
  ]);

  // A refusal is not waited on.
  const clock = fakeClock();
  const refused = await primeForActivation(liveEdge({release: RELEASE}), STAGED, endpoints.site, clock, () => {});
  assert.match(refused.problems.join(), /this release is already active/);
  assert.equal(clock.at, T0);
});

// A first read that hits an entry in its last moment, and a second that
// finds it gone: the edge caches the path, but nothing it holds now is
// proven to last. A short priming, not a refusal: activation primes again.
test('activation primes again when a path\'s first read hits an entry that expires before its second', async () => {
  const at = {at: T0};
  const short = await primeStagedRelease(liveEdge({ages: [299, null], profileAges: [5, 5]}, at), STAGED, endpoints.site, () => at.at);
  assert.deepEqual(short.problems, []);
  assert.ok(short.primedUntil <= T0 + 100, String(short.primedUntil - T0));
  // The sitemap's second read, a miss that arrived at T0 + 200, stored the
  // entry that lasts longest of those read: one stored no later than then.
  assert.equal(short.clearedBy, T0 + 200 + RENDERED_EDGE_TTL_MS);
  // A young hit, then a miss: the edge dropped the entry early or another
  // location answered. No hit followed the miss's store, so the priming is
  // short whatever the first Age said.
  const evicted = await primeStagedRelease(liveEdge({ages: [5, null], profileAges: [5, 5]}), STAGED, endpoints.site, () => T0);
  assert.deepEqual(evicted.problems, []);
  assert.ok(evicted.primedUntil <= T0, String(evicted.primedUntil - T0));
  assert.deepEqual(evicted.unproven, ['/sitemap.xml']);
  const evictedProfile = await primeStagedRelease(liveEdge({profileAges: [5, null]}), STAGED, endpoints.site, () => T0);
  assert.ok(evictedProfile.primedUntil <= T0, String(evictedProfile.primedUntil - T0));
  assert.deepEqual(evictedProfile.unproven, ['/profiles/lars']);
  // Two misses still refuse: the edge cached nothing.
  assert.match((await primeStagedRelease(liveEdge({ages: [null, null]}), STAGED, endpoints.site, () => T0)).problems.join(), /did not cache/);

  const clock = fakeClock();
  const sleeps: number[] = [];
  const timed = {now: clock.now, sleep: async (ms: number) => { sleeps.push(ms); await clock.sleep(ms); }};
  const fetchImpl = liveEdge({ages: [299, null, null, 0], profileAges: [null, 0, null, 0]});
  const lines: string[] = [];
  const primed = await primeForActivation(fetchImpl, STAGED, endpoints.site, timed, (line) => lines.push(line));
  assert.deepEqual(primed.problems, []);
  // It says the entry is unproven, not that it expires in 0 s.
  assert.deepEqual(lines, [
    'the second read of /sitemap.xml missed after its first hit, so no staged entry it holds is proven; ' +
      `waiting ${(RENDERED_EDGE_TTL_MS + EXPIRY_SLACK_MS) / 1000} s for every entry read to expire and priming again`,
  ]);
  // Both paths: both named, in the plural.
  const bothLines: string[] = [];
  await primeForActivation(
    liveEdge({ages: [0, null, null, 0], profileAges: [0, null, null, 0]}),
    STAGED, endpoints.site, fakeClock(), (line) => bothLines.push(line),
  );
  assert.equal(bothLines.length, 1);
  assert.match(bothLines[0], /^the second reads of \/sitemap\.xml and \/profiles\/lars missed after their first hits, so no staged entry they hold is proven; waiting/);
  // Never proven: the refusal names the path too.
  const flapping = await primeForActivation(
    liveEdge({ages: Array(PRIME_ATTEMPTS).fill([0, null]).flat(), profileAges: Array(2 * PRIME_ATTEMPTS).fill(0)}),
    STAGED, endpoints.site, fakeClock(), () => {},
  );
  assert.deepEqual(flapping.problems, [
    `after ${PRIME_ATTEMPTS} attempts the second read of /sitemap.xml missed after its first hit, so no staged entry it ` +
      'holds is proven; run `npm run pages:activate && npm run release:verify` again',
  ]);
  assert.deepEqual(sleeps, [RENDERED_EDGE_TTL_MS + EXPIRY_SLACK_MS]);
  assert.equal(fetchImpl.requests.length, 8);
  assert.ok(primed.primedUntil - clock.at >= MIN_PRIMED_MS);
});

// An edge cache with the worker's TTL, holding a staged-key entry for the
// sitemap and the profile that other readers stored the given seconds ago
// (null: none). A read takes 50 ms each way; a miss asks the renderer
// (200 ms) and stores its answer.
function cachingEdge(ages: {sitemap: number | null; profile: number | null}) {
  const clock = fakeClock();
  const stored = new Map<string, number>();
  if (ages.sitemap !== null) stored.set('/sitemap.xml', clock.at - ages.sitemap * 1000);
  if (ages.profile !== null) stored.set('/profiles/lars', clock.at - ages.profile * 1000);
  const cached = (path: string) => {
    const at = stored.get(path);
    return at !== undefined && clock.at - at < RENDERED_EDGE_TTL_MS ? at : null;
  };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const path = String(input).slice(endpoints.site.length);
    clock.at += 50;
    const headers: Record<string, string> = {[RELEASE_HEADER]: STAGED, [RENDERED_FOR_RELEASE_HEADER]: STAGED};
    const at = cached(path);
    if (at === null) {
      clock.at += 200;
      stored.set(path, clock.at);
    } else {
      headers.age = String(Math.floor((clock.at - at) / 1000));
    }
    clock.at += 50;
    return new Response(path === '/sitemap.xml' ? SITEMAP : shellFor('B2'), {headers});
  }) as typeof fetch;
  // When the entry now cached for path leaves the edge (null: none cached).
  const expiry = (path: string) => {
    const at = cached(path);
    return at === null ? null : at + RENDERED_EDGE_TTL_MS;
  };
  return {clock, fetchImpl, expiry};
}

// Whatever other readers left in the edge cache, activation ends with
// both entries lasting the three minutes, within one wait. Waiting out
// only the entry that expires first is not enough: the other path's entry
// is then the short one, and the two alternate until activation refuses.
test('activation primes both paths fresh whatever ages other readers left them at', async () => {
  const ages = [null, ...Array.from({length: 100}, (_, i) => i * 3), 119, 120, 121, 179, 180, 181, 185, 186, 299, 299.9];
  const refused: string[] = [];
  let longest = 0;
  for (const sitemap of ages) {
    for (const profile of ages) {
      const edge = cachingEdge({sitemap, profile});
      const primed = await primeForActivation(edge.fetchImpl, STAGED, endpoints.site, edge.clock, () => {});
      const state = `sitemap ${sitemap ?? 'uncached'}, profile ${profile ?? 'uncached'}`;
      if (primed.problems.length > 0) {
        refused.push(state);
        continue;
      }
      longest = Math.max(longest, edge.clock.at - T0);
      // The recorded deadline is sound: neither entry leaves before it, and
      // it leaves verification its three minutes.
      for (const path of ['/sitemap.xml', '/profiles/lars']) {
        const expiry = edge.expiry(path);
        assert.ok(expiry !== null && expiry >= primed.primedUntil, `${state}: ${path} expires before primedUntil`);
      }
      assert.ok(primed.primedUntil - edge.clock.at >= MIN_PRIMED_MS, state);
    }
  }
  assert.deepEqual(refused.slice(0, 5), [], `${refused.length} starting states refused`);
  assert.ok(longest <= RENDERED_EDGE_TTL_MS + EXPIRY_SLACK_MS + 2_000, `longest activation ${longest} ms`);
});

test('activation refuses unless the live edge is this release\'s staged deploy', async () => {
  const prime = async (answers: Parameters<typeof liveEdge>[0]) => (await primeStagedRelease(liveEdge(answers), STAGED, endpoints.site, () => T0)).problems;
  // Another release shipped since this one's pages:deploy.
  const other = await prime({release: 'b'.repeat(40)});
  assert.equal(other.length, 1);
  assert.match(other[0], new RegExp(`^the live edge serves /sitemap\\.xml through worker release b{40}, not this release's staged ${STAGED} — the live site is not this release's \`pages:deploy\`: another release has shipped since`));
  assert.match((await prime({release: `${'b'.repeat(40)}-staged`})).join(), /another release has shipped since/);
  assert.match((await prime({release: null})).join(), /through worker release \(none\)/);
  // Activated already.
  assert.match((await prime({release: RELEASE})).join(), new RegExp(`through worker release ${RELEASE}, not this release's staged ${STAGED} — this release is already active`));
  // Served through the staged key but rendered for another: the cache
  // ignores the query, or the renderer does not echo.
  assert.deepEqual(await prime({renderedFor: RELEASE}), [
    `the live edge serves /sitemap.xml rendered for release ${RELEASE}, not the staged ${STAGED} it was read through — ` +
      'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases',
  ]);
  assert.match((await prime({renderedFor: null})).join(), /rendered for release \(none\)[\s\S]*does not echo/);
  assert.deepEqual(await prime({status: 503}), ['the live edge answered 503 for /sitemap.xml']);
  assert.deepEqual(await prime({sitemap: '<urlset></urlset>'}), ['the live edge\'s sitemap lists no public profile to prime']);
});

test('activation checks the second read of each path too', async () => {
  // The first read is a miss the renderer answers for the staged key; the
  // second, from the edge cache, was rendered for another key.
  let reads = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    reads++;
    const path = String(input).slice(endpoints.site.length);
    return new Response(path === '/sitemap.xml' ? SITEMAP : '', {
      status: 200,
      headers: {
        [RELEASE_HEADER]: STAGED,
        [RENDERED_FOR_RELEASE_HEADER]: path === '/profiles/lars' && reads === 4 ? RELEASE : STAGED,
        ...(reads % 2 === 0 ? {age: '0'} : {}),
      },
    });
  }) as typeof fetch;
  const primed = await primeStagedRelease(fetchImpl, STAGED, endpoints.site, () => T0);
  assert.equal(primed.problems.length, 1, primed.problems.join('\n'));
  assert.match(primed.problems[0], /^the live edge serves \/profiles\/lars rendered for release a{40}, not the staged/);
});
