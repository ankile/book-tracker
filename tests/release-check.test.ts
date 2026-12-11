import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {
  edgePurgeTokenProblems,
  immutableAssetPaths,
  purgeEdgeCache,
  releaseTreeProblems,
  sitemapProfilePaths,
  threeggleEnvProblems,
  verifyRelease,
} from '../release-check.ts';

const endpoints = {site: 'https://site.test', origin: 'https://origin.test'};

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

// A site as Cloudflare Pages behaves: known bundle paths are assets, every
// other path is the SPA shell with 200 text/html.
function fakeFetch(parts: {
  sitemap?: Reply;
  rendered: Reply;
  // The worker's edge copy of the profile; defaults to what the renderer
  // serves (a purged edge).
  edge?: Reply;
  siteIndex: string;
  siteAssets: string[];
}): typeof fetch & {requests: string[]} {
  const requests: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    const reply = (r: Reply) => new Response(r.body, {status: r.status, headers: {'content-type': r.type}});
    if (url === `${endpoints.origin}/sitemap.xml`) {
      return reply(parts.sitemap ?? {status: 200, type: 'application/xml', body: SITEMAP});
    }
    if (url === `${endpoints.origin}/profiles/lars`) return reply(parts.rendered);
    if (url === `${endpoints.site}/profiles/lars`) return reply(parts.edge ?? parts.rendered);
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
  assert.deepEqual(await verifyRelease(fetchImpl, shell, endpoints), []);
  assert.ok(fetchImpl.requests.includes(`GET ${endpoints.origin}/profiles/lars`));
  assert.ok(fetchImpl.requests.includes(`GET ${endpoints.site}/profiles/lars`));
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
  const problems = await verifyRelease(fetchImpl, current, endpoints);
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
  const problems = await verifyRelease(fetchImpl, head, endpoints);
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
  const problems = await verifyRelease(fetchImpl, shell, endpoints);
  assert.deepEqual(
    problems.map((p) => p.split(' — ')[0]),
    ['renderer references /_app/immutable/entry/app.A1.js but the site answers 200 text/html; charset=utf-8'],
  );
});

test('a renderer that cannot answer is reported instead of passing vacuously', async () => {
  const shell = shellFor('A1');
  const assets = immutableAssetPaths(shell);
  assert.deepEqual(
    await verifyRelease(fakeFetch({rendered: {status: 503, type: 'text/plain', body: ''}, siteIndex: shell, siteAssets: assets}), shell, endpoints),
    ['renderer answered 503 for /profiles/lars'],
  );
  assert.deepEqual(
    await verifyRelease(fakeFetch({sitemap: {status: 503, type: 'text/plain', body: ''}, rendered: {status: 200, type: 'text/html', body: shell}, siteIndex: shell, siteAssets: assets}), shell, endpoints),
    ['renderer sitemap answered 503'],
  );
  assert.deepEqual(
    await verifyRelease(fakeFetch({sitemap: {status: 200, type: 'application/xml', body: '<urlset></urlset>'}, rendered: {status: 200, type: 'text/html', body: shell}, siteIndex: shell, siteAssets: assets}), shell, endpoints),
    ['renderer sitemap lists no public profile to check'],
  );
});

test('an edge still serving the previous release\'s profile fails until it is purged', async () => {
  const head = shellFor('B2');
  const parts = {
    rendered: {status: 200, type: 'text/html', body: head},
    siteIndex: head,
    siteAssets: immutableAssetPaths(head),
  };
  const problems = await verifyRelease(
    fakeFetch({...parts, edge: {status: 200, type: 'text/html', body: shellFor('A1')}}),
    head,
    endpoints,
  );
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /the edge serves a cached \/profiles\/lars whose shell differs from HEAD[\s\S]*npm run pages:purge/);
  assert.deepEqual(
    await verifyRelease(fakeFetch({...parts, edge: {status: 503, type: 'text/plain', body: ''}}), head, endpoints),
    ['site answered 503 for /profiles/lars'],
  );
});

function purgeFetch(status: number, body: string, type = 'application/json'): typeof fetch & {calls: Array<{url: string; init: RequestInit | undefined}>} {
  const calls: Array<{url: string; init: RequestInit | undefined}> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({url: String(input), init});
    return new Response(body, {status, headers: {'content-type': type}});
  }) as typeof fetch & {calls: typeof calls};
  impl.calls = calls;
  return impl;
}

test('the edge purge purges everything in the zone and accepts only an explicit success', async () => {
  const ok = purgeFetch(200, JSON.stringify({success: true, errors: [], messages: [], result: {id: 'zone'}}));
  await purgeEdgeCache(ok, 'token-1', 'zone-1');
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].url, 'https://api.cloudflare.com/client/v4/zones/zone-1/purge_cache');
  assert.equal(ok.calls[0].init?.method, 'POST');
  assert.equal(new Headers(ok.calls[0].init?.headers).get('authorization'), 'Bearer token-1');
  assert.deepEqual(JSON.parse(String(ok.calls[0].init?.body)), {purge_everything: true});

  await assert.rejects(
    purgeEdgeCache(purgeFetch(403, JSON.stringify({success: false, errors: [{code: 10000, message: 'Authentication error'}]})), 't', 'z'),
    /edge cache purge failed: 403[\s\S]*Authentication error/,
  );
  await assert.rejects(
    purgeEdgeCache(purgeFetch(200, JSON.stringify({success: false, errors: [{code: 1134, message: 'rate limited'}]})), 't', 'z'),
    /edge cache purge failed: 200[\s\S]*rate limited/,
  );
  await assert.rejects(purgeEdgeCache(purgeFetch(200, 'OK', 'text/plain'), 't', 'z'), /edge cache purge failed: 200 OK/);
  const transport = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  await assert.rejects(purgeEdgeCache(transport, 't', 'z'), /fetch failed/);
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

test('a shipped Functions dotenv file may omit Threeggle but never misdirect it in production', () => {
  const name = 'functions/.env.project';
  const good = 'THREEGGLE_API_URL=https://example-123.convex.site/api/time-tracking/v1\n';
  // No file, or a file without Threeggle settings: the code default applies.
  assert.deepEqual(threeggleEnvProblems(null, name), []);
  assert.deepEqual(threeggleEnvProblems('OTHER=1\n', name), []);
  assert.deepEqual(threeggleEnvProblems(good, name), []);
  assert.deepEqual(threeggleEnvProblems(`# comment\n\nTHREEGGLE_API_URL="https://example-123.convex.site/api/time-tracking/v1"\n`, name), []);
  assert.match(threeggleEnvProblems('THREEGGLE_API_URL=\n', name).join(), /functions\/\.env\.project sets THREEGGLE_API_URL to a value that is not a URL/);
  assert.match(threeggleEnvProblems('THREEGGLE_API_URL=not a url\n', name).join(), /not a URL/);
  for (const url of [
    'http://example-123.convex.site/api/time-tracking/v1',
    'https://example-123.convex.site',
    'https://example-123.convex.site/api/time-tracking/v1?x=1',
    'https://user:pw@example-123.convex.site/api/time-tracking/v1',
    'https://localhost/api/time-tracking/v1',
    'https://10.0.0.1/api/time-tracking/v1',
  ]) {
    assert.match(threeggleEnvProblems(`THREEGGLE_API_URL=${url}\n`, name).join(), /public https endpoint/, url);
  }
  // THREEGGLE_LOCAL_MODE refuses with or without a URL beside it.
  assert.match(threeggleEnvProblems(`${good}THREEGGLE_LOCAL_MODE=isolated\n`, name).join(), /sets THREEGGLE_LOCAL_MODE/);
  assert.match(threeggleEnvProblems('THREEGGLE_LOCAL_MODE=isolated\n', name).join(), /sets THREEGGLE_LOCAL_MODE/);
  assert.match(threeggleEnvProblems('just text\n', name).join(), /not KEY=VALUE/);
});

test('a release needs the edge purge token before it deploys anything', () => {
  assert.match(edgePurgeTokenProblems(undefined).join(), /CLOUDFLARE_API_TOKEN is not set/);
  assert.match(edgePurgeTokenProblems('').join(), /CLOUDFLARE_API_TOKEN is not set/);
  assert.deepEqual(edgePurgeTokenProblems('token'), []);
});

// The guard as `npm run release` runs it, in a scratch repository holding
// the committed guard: ignored Functions dotenv files still ship with
// `firebase deploy`, so the guard reads them; a missing purge token refuses
// before either deploy.
test('the release guard reads ignored Functions dotenv files and requires the purge token', async () => {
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
    const guard = (token: string | undefined) => {
      const env = {...process.env};
      delete env.CLOUDFLARE_API_TOKEN;
      if (token !== undefined) env.CLOUDFLARE_API_TOKEN = token;
      try {
        return {ok: true, out: execFileSync(process.execPath, ['release-guard.ts'], {cwd: dir, env, encoding: 'utf8', stdio: 'pipe'})};
      } catch (error) {
        return {ok: false, out: String((error as {stderr: string}).stderr)};
      }
    };
    assert.equal(guard('token').ok, true);
    const noToken = guard(undefined);
    assert.equal(noToken.ok, false);
    assert.match(noToken.out, /CLOUDFLARE_API_TOKEN is not set/);

    const project = (JSON.parse(await readFile('.firebaserc', 'utf8')) as {projects: {default: string}}).projects.default;
    // A developer's leftover project file naming the production endpoint keeps deploying.
    await writeFile(join(dir, `functions/.env.${project}`), 'THREEGGLE_API_URL=https://example-123.convex.site/api/time-tracking/v1\n');
    assert.equal(guard('token').ok, true);
    for (const name of ['functions/.env', `functions/.env.${project}`, 'functions/.env.default']) {
      await writeFile(join(dir, name), 'THREEGGLE_LOCAL_MODE=isolated\n');
      const refused = guard('token');
      assert.equal(refused.ok, false, name);
      assert.ok(refused.out.includes(`${name} sets THREEGGLE_LOCAL_MODE`), refused.out);
      await rm(join(dir, name));
    }
    await writeFile(join(dir, 'functions/.env'), 'THREEGGLE_API_URL=http://127.0.0.1:3321/api/time-tracking/v1\n');
    assert.match(guard('token').out, /functions\/\.env sets THREEGGLE_API_URL .*public https endpoint/);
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
  assert.deepEqual(threeggleEnvProblems(`THREEGGLE_API_URL=${url}\n`, 'default'), []);
});
