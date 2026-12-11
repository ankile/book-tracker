import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

import {crawlLiveRelease, mergeCarriedFiles, referencedImmutablePaths, rendererProfileUrl} from '../cloudflare/carry-over.ts';

const SITE = 'https://site.test';

// Shapes copied from a real build: Vite's preload map and static/dynamic
// imports in an entry, the service worker's precache list, the index's
// modulepreload and stylesheet links, a stylesheet's url() references.
const APP_ENTRY = [
  'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["../nodes/0.N0.js","../chunks/Shared.js","../assets/0.S0.css"])))=>i.map(i=>d[i]);',
  'import{a as e}from"../chunks/Shared.js";import"../chunks/SideEffect.js";',
  'const n=[()=>e(()=>import("../nodes/0.N0.js"),__vite__mapDeps([0,1,2]),import.meta.url),()=>import(`./start.E1.js`)];',
  'const g="//www.google.com/images/cleardot.gif",u=new URL("https://example.test/x.js"),q=t.url(t);',
].join('\n');

test('reference extraction resolves every static, dynamic, preload-map and stylesheet reference', () => {
  assert.deepEqual(referencedImmutablePaths(APP_ENTRY, '/_app/immutable/entry/app.E1.js'), [
    '/_app/immutable/assets/0.S0.css',
    '/_app/immutable/chunks/Shared.js',
    '/_app/immutable/chunks/SideEffect.js',
    '/_app/immutable/entry/start.E1.js',
    '/_app/immutable/nodes/0.N0.js',
  ]);
  assert.deepEqual(
    referencedImmutablePaths('import{x}from"./Sibling.js";export{x};', '/_app/immutable/chunks/Shared.js'),
    ['/_app/immutable/chunks/Sibling.js'],
  );
});

test('reference extraction reads HTML documents and the service worker precache list', () => {
  const html = `<link href="/_app/immutable/entry/start.E1.js" rel="modulepreload">
    <link href="/_app/immutable/assets/0.S0.css" rel="stylesheet"><link rel="icon" href="/favicon.ico">
    <script>Promise.all([import("/_app/immutable/entry/start.E1.js"), import("/_app/immutable/entry/app.E1.js")])</script>`;
  assert.deepEqual(referencedImmutablePaths(html, '/profiles/lars'), [
    '/_app/immutable/assets/0.S0.css',
    '/_app/immutable/entry/app.E1.js',
    '/_app/immutable/entry/start.E1.js',
  ]);
  const worker = 'const s=location.pathname.split("/").slice(0,-1).join("/"),l=[s+"/_app/immutable/entry/app.E1.js",s+"/_app/immutable/nodes/7.N7.js","/manifest.json"];';
  assert.deepEqual(referencedImmutablePaths(worker, '/service-worker.js'), [
    '/_app/immutable/entry/app.E1.js',
    '/_app/immutable/nodes/7.N7.js',
  ]);
});

// A rendered profile carries reader data: book titles in the snapshot
// text, the profile-bootstrap JSON and the ld+json block. Text is escaped
// for HTML (quotes become entities) but backticks are not, and inside JSON
// a title is a quoted string, so each of these looks like a quoted path.
const HOSTILE_TITLE = '/_app/immutable/x.js';
const RENDERED_PROFILE = [
  '<link href="/_app/immutable/entry/app.B.js" rel="modulepreload"><link href="/_app/immutable/assets/0.B.css" rel="stylesheet">',
  '<script data-server-profile-meta type="application/ld+json">{"name":"/_app/immutable/ld.js"}</script>',
  '<div id="profile-snapshot-slot"><main><h2>`/_app/immutable/tick.js`</h2><p>&#39;/_app/immutable/q.js&#39;</p></main>',
  `<script id="profile-bootstrap" type="application/json">{"books":[{"title":"${HOSTILE_TITLE}"},{"title":"say \\"/_app/immutable/esc.js\\""},{"title":"'/_app/immutable/single.js'"}]}</script></div>`,
  '<div id="app-shell"><script>Promise.all([import("/_app/immutable/entry/start.B.js")])</script>',
  '<script type="module">import("/_app/immutable/entry/mod.B.js")</script></div>',
].join('\n');

test('reference extraction reads only what a document loads, never reader data in a rendered profile', () => {
  assert.deepEqual(referencedImmutablePaths(RENDERED_PROFILE, '/profiles/lars'), [
    '/_app/immutable/assets/0.B.css',
    '/_app/immutable/entry/app.B.js',
    '/_app/immutable/entry/mod.B.js',
    '/_app/immutable/entry/start.B.js',
  ]);
});

test('a book titled like a bundle file neither is fetched nor stops the release', async () => {
  const files = {
    ...releaseB(),
    '/profiles/lars': RENDERED_PROFILE,
    '/_app/immutable/entry/start.B.js': 'export const start=1;',
    '/_app/immutable/entry/mod.B.js': 'export const mod=1;',
  };
  const site = liveSite(files);
  const carried = await crawlLiveRelease({fetchImpl: site, site: SITE, roots: ROOTS, hasLocally: () => false});
  assert.ok(!site.requests.includes(HOSTILE_TITLE), site.requests.join());
  assert.ok(carried.some((file) => file.path === '/_app/immutable/entry/start.B.js'));
});

test('url() counts in stylesheets only, and never for other hosts or data URIs', () => {
  const css = '@font-face{src:url(../assets/font.F1.woff2) format("woff2"),url("../assets/font.F1.woff")}' +
    '.a{background:url(data:image/svg+xml;base64,AAAA)}.b{background:url(https://cdn.test/x.png)}.c{background:url( \'./icon.I1.svg\' )}';
  assert.deepEqual(referencedImmutablePaths(css, '/_app/immutable/assets/0.S0.css'), [
    '/_app/immutable/assets/font.F1.woff',
    '/_app/immutable/assets/font.F1.woff2',
    '/_app/immutable/assets/icon.I1.svg',
  ]);
  // The same text inside JavaScript is a call, not a file reference.
  assert.deepEqual(referencedImmutablePaths('const a=x.url(t),b=y.url(../assets/nope.png);', '/_app/immutable/chunks/A.js'), []);
});

type Files = Record<string, string>;

// A live site as Cloudflare Pages serves it: known paths are files, every
// other path is the SPA shell with 200 text/html.
function liveSite(files: Files): typeof fetch & {requests: string[]} {
  const requests: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    const body = files[url.pathname];
    if (body === undefined) {
      return new Response('<!doctype html><html></html>', {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}});
    }
    const extension = url.pathname.split('.').pop() ?? '';
    const type = {css: 'text/css', js: 'text/javascript', png: 'image/png'}[extension] ?? 'text/html';
    return new Response(body, {status: 200, headers: {'content-type': type}});
  }) as typeof fetch & {requests: string[]};
  impl.requests = requests;
  return impl;
}

// Release "B": an index, a service worker and a profile shell whose
// references reach a node only through the entry's preload map, and a font
// only through a stylesheet.
function releaseB(): Files {
  return {
    '/': '<link href="/_app/immutable/entry/app.B.js" rel="modulepreload">',
    '/service-worker.js': 'l=[s+"/_app/immutable/entry/app.B.js"]',
    '/profiles/lars': '<link href="/_app/immutable/entry/app.B.js" rel="modulepreload"><link href="/_app/immutable/assets/0.B.css" rel="stylesheet">',
    '/_app/immutable/entry/app.B.js': 'm.f=["../nodes/1.B.js","../assets/0.B.css"];import{a}from"../chunks/Shared.js";',
    '/_app/immutable/nodes/1.B.js': 'import("../chunks/Lazy.B.js")',
    '/_app/immutable/chunks/Lazy.B.js': 'export const lazy=1;',
    '/_app/immutable/chunks/Shared.js': 'export const a=1;',
    '/_app/immutable/assets/0.B.css': '.x{background:url(./bg.B.png)}',
    '/_app/immutable/assets/bg.B.png': 'PNG',
  };
}

const ROOTS = [`${SITE}/`, `${SITE}/service-worker.js`, `${SITE}/profiles/lars`];

test('the crawl carries every file the live release reaches that the new build lacks', async () => {
  const site = liveSite(releaseB());
  const carried = await crawlLiveRelease({fetchImpl: site, site: SITE, roots: ROOTS, hasLocally: () => false});
  assert.deepEqual(carried.map((file) => file.path), [
    '/_app/immutable/assets/0.B.css',
    '/_app/immutable/assets/bg.B.png',
    '/_app/immutable/chunks/Lazy.B.js',
    '/_app/immutable/chunks/Shared.js',
    '/_app/immutable/entry/app.B.js',
    '/_app/immutable/nodes/1.B.js',
  ]);
  assert.equal(new TextDecoder().decode(carried.find((file) => file.path.endsWith('bg.B.png'))?.body), 'PNG');
});

test('a file the new build already has is neither fetched nor crawled', async () => {
  const site = liveSite(releaseB());
  const carried = await crawlLiveRelease({
    fetchImpl: site,
    site: SITE,
    roots: ROOTS,
    hasLocally: (path) => path === '/_app/immutable/chunks/Shared.js' || path === '/_app/immutable/nodes/1.B.js',
  });
  assert.ok(!site.requests.includes('/_app/immutable/chunks/Shared.js'));
  assert.ok(!site.requests.includes('/_app/immutable/nodes/1.B.js'));
  // Lazy.B.js is reachable only through the local node, so it is local too.
  assert.deepEqual(carried.map((file) => file.path), [
    '/_app/immutable/assets/0.B.css',
    '/_app/immutable/assets/bg.B.png',
    '/_app/immutable/entry/app.B.js',
  ]);
});

test('a referenced file the live site cannot serve stops the release', async () => {
  const missing = releaseB();
  delete missing['/_app/immutable/chunks/Lazy.B.js'];
  await assert.rejects(
    crawlLiveRelease({fetchImpl: liveSite(missing), site: SITE, roots: ROOTS, hasLocally: () => false}),
    /Lazy\.B\.js answered with the application shell/,
  );

  const notFound = (async (input: RequestInfo | URL) =>
    String(input).endsWith('Shared.js') ? new Response('', {status: 404}) : liveSite(releaseB())(input)) as typeof fetch;
  await assert.rejects(
    crawlLiveRelease({fetchImpl: notFound, site: SITE, roots: ROOTS, hasLocally: () => false}),
    /Shared\.js answered 404/,
  );

  const rootDown = (async () => new Response('', {status: 503})) as typeof fetch;
  await assert.rejects(
    crawlLiveRelease({fetchImpl: rootDown, site: SITE, roots: ROOTS, hasLocally: () => false}),
    /https:\/\/site\.test\/ answered 503/,
  );
});

test('a live release that references nothing is refused rather than read as nothing to carry', async () => {
  const empty = liveSite({'/': '<html></html>', '/service-worker.js': '', '/profiles/lars': '<html></html>'});
  await assert.rejects(
    crawlLiveRelease({fetchImpl: empty, site: SITE, roots: ROOTS, hasLocally: () => false}),
    /references no \/_app\/immutable\/ files/,
  );
});

test('consecutive releases keep only the previous release: files carried into it drop out of the next', async () => {
  // The live upload is release B plus release A's carried files, but only
  // B's documents are served, so only B is reachable.
  const live = {
    ...releaseB(),
    '/_app/immutable/entry/app.A.js': 'import"../chunks/Old.A.js";',
    '/_app/immutable/chunks/Old.A.js': '',
  };
  const carried = await crawlLiveRelease({fetchImpl: liveSite(live), site: SITE, roots: ROOTS, hasLocally: () => false});
  assert.ok(carried.every((file) => !file.path.includes('.A.')), carried.map((file) => file.path).join());
  assert.equal(carried.length, 6);
});

test('the merge writes carried files beside the new build and never overwrites one of its files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'carry-over-'));
  try {
    const dist = pathToFileURL(`${root}/`);
    await mkdir(join(root, '_app/immutable/entry'), {recursive: true});
    await writeFile(join(root, '_app/immutable/entry/app.C.js'), 'new');
    const encode = (text: string) => new TextEncoder().encode(text);

    await mergeCarriedFiles(dist, [
      {path: '/_app/immutable/entry/app.B.js', body: encode('old entry')},
      {path: '/_app/immutable/assets/fonts/f.B.woff2', body: encode('font')},
    ]);
    assert.equal(await readFile(join(root, '_app/immutable/entry/app.B.js'), 'utf8'), 'old entry');
    assert.equal(await readFile(join(root, '_app/immutable/assets/fonts/f.B.woff2'), 'utf8'), 'font');
    assert.equal(await readFile(join(root, '_app/immutable/entry/app.C.js'), 'utf8'), 'new');

    await assert.rejects(
      mergeCarriedFiles(dist, [{path: '/_app/immutable/entry/app.C.js', body: encode('old')}]),
      /EEXIST/,
    );
    assert.equal(await readFile(join(root, '_app/immutable/entry/app.C.js'), 'utf8'), 'new');
    await assert.rejects(
      mergeCarriedFiles(dist, [{path: '/index.html', body: encode('x')}]),
      /refusing to write \/index\.html/,
    );
    await assert.rejects(
      mergeCarriedFiles(dist, [{path: '/_app/immutable/../../escape.js', body: encode('x')}]),
      /refusing to write/,
    );
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('the renderer root is its first sitemap profile; a sitemap failure names the escape hatch', async () => {
  const answer = (status: number, body: string) => (async () => new Response(body, {status})) as typeof fetch;
  const xml = '<urlset><url><loc>https://r.test/</loc></url><url><loc>https://r.test/profiles/lars</loc></url></urlset>';
  assert.equal(await rendererProfileUrl(answer(200, xml), 'https://r.test'), 'https://r.test/profiles/lars');
  await assert.rejects(rendererProfileUrl(answer(503, ''), 'https://r.test'), /answered 503; CARRY_OVER_SKIP_RENDERER=1 npm run release/);
  await assert.rejects(rendererProfileUrl(answer(200, '<urlset></urlset>'), 'https://r.test'), /no public profile[\s\S]*CARRY_OVER_SKIP_RENDERER=1 npm run release/);
});
