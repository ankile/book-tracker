import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {RELEASE_HEADER, RENDERED_FOR_RELEASE_HEADER} from '../cloudflare/worker.ts';
import {
  immutableAssetPaths,
  releaseTreeProblems,
  sitemapProfilePaths,
  threeggleEnvProblems,
  verifyRelease,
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
  siteIndex: string;
  siteAssets: string[];
}): typeof fetch & {requests: string[]} {
  const requests: string[] = [];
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
    const given = (value: string | null | undefined) => value === undefined ? RELEASE : value;
    const sitemap = parts.sitemap ?? {status: 200, type: 'application/xml', body: SITEMAP};
    if (url === `${endpoints.origin}/sitemap.xml`) return reply(sitemap);
    if (url === `${endpoints.origin}/profiles/lars`) return reply(parts.rendered);
    if (url === `${endpoints.site}/profiles/lars`) {
      return reply(parts.edge ?? parts.rendered, given(parts.edgeRelease), given(parts.edgeRenderedFor));
    }
    if (url === `${endpoints.site}/sitemap.xml`) {
      return reply(sitemap, given(parts.sitemapRelease), given(parts.sitemapRenderedFor));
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
  assert.deepEqual(await verifyRelease(fetchImpl, shell, RELEASE, endpoints), []);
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
  const problems = await verifyRelease(fetchImpl, current, RELEASE, endpoints);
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
  const problems = await verifyRelease(fetchImpl, head, RELEASE, endpoints);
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
  const problems = await verifyRelease(fetchImpl, shell, RELEASE, endpoints);
  assert.deepEqual(
    problems.map((p) => p.split(' — ')[0]),
    ['renderer references /_app/immutable/entry/app.A1.js but the site answers 200 text/html; charset=utf-8'],
  );
});

test('a renderer that cannot answer is reported instead of passing vacuously', async () => {
  const shell = shellFor('A1');
  const assets = immutableAssetPaths(shell);
  assert.deepEqual(
    await verifyRelease(fakeFetch({rendered: {status: 503, type: 'text/plain', body: ''}, siteIndex: shell, siteAssets: assets}), shell, RELEASE, endpoints),
    ['renderer answered 503 for /profiles/lars'],
  );
  assert.deepEqual(
    await verifyRelease(fakeFetch({sitemap: {status: 503, type: 'text/plain', body: ''}, rendered: {status: 200, type: 'text/html', body: shell}, siteIndex: shell, siteAssets: assets}), shell, RELEASE, endpoints),
    ['renderer sitemap answered 503'],
  );
  assert.deepEqual(
    await verifyRelease(fakeFetch({sitemap: {status: 200, type: 'application/xml', body: '<urlset></urlset>'}, rendered: {status: 200, type: 'text/html', body: shell}, siteIndex: shell, siteAssets: assets}), shell, RELEASE, endpoints),
    ['renderer sitemap lists no public profile to check'],
  );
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
  const problems = await verifyRelease(
    fakeFetch({...parts, edge: {status: 200, type: 'text/html', body: shellFor('A1')}}),
    head,
    RELEASE,
    endpoints,
  );
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /the edge serves a cached \/profiles\/lars whose shell differs from HEAD[\s\S]*cached before the backend deploy/);
  assert.deepEqual(
    await verifyRelease(fakeFetch({...parts, edge: {status: 503, type: 'text/plain', body: ''}}), head, RELEASE, endpoints),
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
  const staged = await verifyRelease(fakeFetch({...parts, edgeRelease: `${RELEASE}-staged`, sitemapRelease: `${RELEASE}-staged`}), head, RELEASE, endpoints);
  assert.equal(staged.length, 2, staged.join('\n'));
  assert.match(staged[0], new RegExp(`the edge serves /profiles/lars through worker release ${RELEASE}-staged, not HEAD's ${RELEASE} — the release stopped before \`npm run pages:activate\``));
  assert.match(staged[1], /the edge serves \/sitemap\.xml through worker release/);
  // Another commit's worker, or one from before release keys.
  const other = await verifyRelease(fakeFetch({...parts, edgeRelease: 'b'.repeat(40)}), head, RELEASE, endpoints);
  assert.deepEqual(other.map((p) => p.split(' — ')[1]), ['the site was not deployed from this commit']);
  const none = await verifyRelease(fakeFetch({...parts, sitemapRelease: null}), head, RELEASE, endpoints);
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
  const ignored = await verifyRelease(
    fakeFetch({...parts, edgeRenderedFor: `${RELEASE}-staged`, sitemapRenderedFor: `${RELEASE}-staged`}),
    head,
    RELEASE,
    endpoints,
  );
  assert.equal(ignored.length, 2, ignored.join('\n'));
  assert.equal(
    ignored[0],
    `the edge serves /profiles/lars rendered for release ${RELEASE}-staged, not HEAD's ${RELEASE} — ` +
      'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases',
  );
  assert.match(ignored[1], new RegExp(`^the edge serves /sitemap\\.xml rendered for release ${RELEASE}-staged, not HEAD's`));
  // The sitemap is checked on its own.
  const sitemapOnly = await verifyRelease(fakeFetch({...parts, sitemapRenderedFor: 'b'.repeat(40)}), head, RELEASE, endpoints);
  assert.equal(sitemapOnly.length, 1, sitemapOnly.join('\n'));
  assert.match(sitemapOnly[0], /^the edge serves \/sitemap\.xml rendered for release b{40}, not HEAD's/);
  // A renderer that does not echo (deployed from before the echo, or not
  // from this commit) cannot prove anything and fails.
  const silent = await verifyRelease(fakeFetch({...parts, edgeRenderedFor: null}), head, RELEASE, endpoints);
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
