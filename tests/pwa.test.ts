import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const manifestPath = new URL('../static/manifest.json', import.meta.url);
const appTemplatePath = new URL('../src/app.html', import.meta.url);
const robotsPath = new URL('../static/robots.txt', import.meta.url);
const staticDir = new URL('../static/', import.meta.url);
const profileCardPath = new URL('social/profile-card.jpg', staticDir);
// Every file under static/ is served unauthenticated from the CDN; egress is
// billed per byte and cannot be capped (SEC-067), so nothing fat lives here.
const MAX_STATIC_FILE_BYTES = 150 * 1024;

function jpegDimensions(jpeg: Buffer): { width: number; height: number } {
  assert.equal(jpeg.readUInt16BE(0), 0xffd8, 'not a JPEG');
  let offset = 2;
  while (offset < jpeg.length) {
    assert.equal(jpeg[offset], 0xff, `bad marker at ${offset}`);
    const marker = jpeg[offset + 1];
    const length = jpeg.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: jpeg.readUInt16BE(offset + 5), width: jpeg.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  throw new Error('no SOF marker');
}

async function walk(dir: URL): Promise<URL[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const child = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, dir);
    return entry.isDirectory() ? walk(child) : [child];
  }));
  return files.flat();
}
const firebaseConfigPath = new URL('../firebase.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

test('manifest has a stable standalone launch configuration', () => {
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.background_color, manifest.theme_color);
});

test('declared app icons exist at their exact dimensions without alpha', async () => {
  for (const icon of manifest.icons) {
    const file = new URL(`../static${icon.src}`, import.meta.url);
    const png = await readFile(file);
    const [expectedWidth, expectedHeight] = icon.sizes.split('x').map(Number);

    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16), expectedWidth);
    assert.equal(png.readUInt32BE(20), expectedHeight);
    assert.equal(png[25], 2, `${icon.src} must be an opaque RGB PNG`);
  }
});

test('iPhone metadata and launch colors match the manifest', async () => {
  const html = await readFile(appTemplatePath, 'utf8');

  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.match(html, /rel="apple-touch-icon"/);
  assert.match(html, new RegExp(`theme-color" content="${manifest.theme_color}"`));
  assert.match(html, new RegExp(`background-color: ${manifest.background_color}`));
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net/);
});

test('profile social card is a JPEG at the large-preview size declared by the renderer', async () => {
  const jpeg = await readFile(profileCardPath);

  assert.deepEqual(jpegDimensions(jpeg), { width: 1200, height: 630 });
  assert.ok(jpeg.length < 100 * 1024, `profile card is ${jpeg.length} bytes`);
});

test('no file under static/ is large enough to be a cheap egress target', async () => {
  const files = await walk(staticDir);
  assert.ok(files.some((file) => file.href === profileCardPath.href), 'static/ walk missed the profile card');
  for (const file of files) {
    const { size } = await stat(file);
    assert.ok(size <= MAX_STATIC_FILE_BYTES, `${file.pathname} is ${size} bytes`);
  }
  assert.ok(!files.some((file) => file.pathname.includes('/static/screenshots/')), 'screenshots belong in docs/, not static/');
});

test('robots allow crawling and advertise the generated sitemap', async () => {
  const robots = await readFile(robotsPath, 'utf8');

  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/book\.ankile\.com\/sitemap\.xml$/m);
  assert.doesNotMatch(robots, /Disallow:\s*\/profiles/i);
});

test('the Firebase Hosting site is retired to a redirect: no rewrites, nothing servable', async () => {
  const config = JSON.parse(await readFile(firebaseConfigPath, 'utf8'));
  const hosting = config.hosting;

  assert.equal(hosting.public, 'hosting-retired');
  assert.equal(hosting.rewrites, undefined);
  // Two rules: the bare root (a glob catch-all does not match `/` on
  // Hosting) and a regex catch-all that keeps the reserved /__/ namespace
  // for Firebase Auth's hosted action page — its behaviour is pinned in
  // tests/hosting-redirect.test.ts; this pins the shape.
  assert.equal(hosting.redirects.length, 2);
  assert.deepEqual(hosting.redirects[0], {source: '/', destination: 'https://book.ankile.com/', type: 301});
  const catchAll = hosting.redirects[1];
  assert.equal(catchAll.source, undefined, 'the catch-all must be a regex, not a glob');
  assert.match(catchAll.regex, /^\^\//);
  assert.equal(catchAll.destination, 'https://book.ankile.com/:path');
  assert.equal(catchAll.type, 301);
  assert.equal(JSON.stringify(hosting).includes('publicweb'), false);
  assert.equal(JSON.stringify(hosting).includes('pinTag'), false);

  const retired = await readdir(new URL('../hosting-retired/', import.meta.url));
  assert.deepEqual(retired, ['404.html']);
});

test('JavaScript clients skip the crawler snapshot instead of flashing a second profile design', async () => {
  const html = await readFile(appTemplatePath, 'utf8');

  assert.match(html, /document\.documentElement\.classList\.add\('js'\)/);
  assert.match(html, /html:not\(\.js\) #profile-snapshot-slot:not\(:empty\) \+ #app-shell/);
  assert.match(html, /html\.js #profile-snapshot-slot:not\(:empty\)/);
});

// The service worker itself, run against in-memory caches and a scripted
// network: these tests exercise its event handlers, not its source text.
const ORIGIN = 'https://book.test';
const workerBuilds: Record<string, { build: string[]; files: string[]; version: string }> = {};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '$service-worker') {
      const key = new URL(context.parentURL ?? '').searchParams.get('worker') ?? '';
      const source = `export const {build, files, version} = globalThis.__workerBuilds[${JSON.stringify(key)}];`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}#${key}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
Object.assign(globalThis, { __workerBuilds: workerBuilds });

// Relative URLs resolve against the worker's origin, as they do in a worker.
class WorkerRequest extends Request {
  constructor(input: string, init?: RequestInit) { super(new URL(input, ORIGIN), init); }
}
Object.assign(globalThis, { Request: WorkerRequest });

type FakeRequest = { url: string; method: string; mode: string; cache?: string };
type Handler = (event: Record<string, unknown>) => void;

class MemoryCache {
  entries = new Map<string, Response>();
  network: (request: FakeRequest) => Promise<Response>;
  constructor(network: (request: FakeRequest) => Promise<Response>) {
    this.network = network;
  }
  async addAll(requests: (string | Request)[]) {
    const fetched = await Promise.all(requests.map(async (input) => {
      const request = typeof input === 'string'
        ? { url: new URL(input, ORIGIN).href, method: 'GET', mode: 'cors' }
        : { url: input.url, method: input.method, mode: input.mode, cache: input.cache };
      const response = await this.network(request);
      if (!response.ok) throw new TypeError(`addAll: ${request.url} answered ${response.status}`);
      return [new URL(request.url).pathname, response] as const;
    }));
    for (const [path, response] of fetched) this.entries.set(path, response);
  }
  async match(input: string | FakeRequest) {
    const path = typeof input === 'string' ? input : new URL(input.url).pathname;
    return this.entries.get(path)?.clone();
  }
}

async function startWorker(name: string, release: { build: string[]; files?: string[]; shell: string }, existingCaches: string[] = []) {
  workerBuilds[name] = { build: release.build, files: release.files ?? ['/manifest.json'], version: name };
  const handlers = new Map<string, Handler>();
  const fetches: FakeRequest[] = [];
  let offline = false;
  let skippedWaiting = 0;
  const network = async (request: FakeRequest) => {
    fetches.push(request);
    if (offline) throw new TypeError('Failed to fetch');
    const path = new URL(request.url).pathname;
    if (path === '/' || path.startsWith('/profiles/')) return new Response(path === '/' ? release.shell : `<p>${path}</p>`, { headers: { 'content-type': 'text/html' } });
    return new Response(`network ${path}`);
  };
  const store = new Map<string, MemoryCache>(existingCaches.map((key) => [key, new MemoryCache(network)]));
  const caches = {
    async open(key: string) {
      if (!store.has(key)) store.set(key, new MemoryCache(network));
      return store.get(key);
    },
    async keys() { return [...store.keys()]; },
    async delete(key: string) { return store.delete(key); },
    async match(request: FakeRequest) {
      for (const cache of store.values()) {
        const hit = await cache.match(request);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  Object.assign(globalThis, {
    caches,
    fetch: network,
    self: {
      location: { origin: ORIGIN },
      clients: { claim: async () => {} },
      skipWaiting: async () => { skippedWaiting += 1; },
      addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    },
  });
  await import(`../src/service-worker.ts?worker=${name}`);

  const lifecycle = async (type: string, data?: unknown) => {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get(type)?.({ data, waitUntil: (promise: Promise<unknown>) => { pending = promise; } });
    await pending;
  };
  return {
    caches: store,
    fetches,
    skippedWaiting: () => skippedWaiting,
    setOffline: (value: boolean) => { offline = value; },
    install: () => lifecycle('install'),
    activate: () => lifecycle('activate'),
    message: (data: unknown) => lifecycle('message', data),
    // Resolves to the worker's response, or undefined when it lets the
    // browser handle the request itself.
    async request(path: string, mode = 'navigate'): Promise<Response | undefined> {
      let answer: Promise<Response> | undefined;
      const request: FakeRequest = { url: new URL(path, ORIGIN).href, method: 'GET', mode };
      handlers.get('fetch')?.({ request, respondWith: (response: Promise<Response>) => { answer = response; } });
      return answer;
    },
  };
}

const releaseA = {
  build: ['/_app/immutable/entry/start.A.js', '/_app/immutable/chunks/a.js'],
  shell: '<script type="module">import("/_app/immutable/entry/start.A.js")</script><link rel="modulepreload" href="/_app/immutable/chunks/a.js">',
};

test('a cold launch on any app route paints from the cached shell without waiting on the network', async () => {
  const worker = await startWorker('cold-launch', releaseA);
  await worker.install();
  await worker.activate();
  worker.fetches.length = 0;

  // Every client-rendered page in src/routes, with its parameters filled in:
  // a new route must not silently fall back to network-first.
  const routes = (await walk(new URL('../src/routes/', import.meta.url)))
    .filter((file) => file.pathname.endsWith('/+page.svelte'))
    .map((file) => file.pathname.split('/src/routes')[1].replace(/\/\+page\.svelte$/, '').replace(/\[[^\]]+\]/g, 'x') || '/');
  assert.ok(routes.includes('/profiles/x') && routes.includes('/admin/works/x'), `route walk found ${routes}`);
  for (const route of routes.filter((path) => !path.startsWith('/profiles/'))) {
    const response = await worker.request(route);
    assert.ok(response, `${route} was left to the network`);
    assert.equal(await response.text(), releaseA.shell, route);
  }
  assert.deepEqual(worker.fetches, [], 'an app navigation must not touch the network');
});

test('a dev worker (no build list) leaves app navigations to the network', async () => {
  // Under vite dev "/" is server-rendered as the Reading page; serving it
  // for /me would hydrate Reading at /me.
  const worker = await startWorker('dev-server', { ...releaseA, build: [] });
  await worker.install();
  await worker.activate();
  worker.fetches.length = 0;
  for (const route of ['/me', '/to-read', '/books/x']) {
    worker.fetches.length = 0;
    const response = await worker.request(route);
    assert.equal(await response?.text(), `network ${route}`, route);
    assert.equal(worker.fetches.length, 1, `${route} must ask the network in dev`);
  }
});

test('server-rendered and unknown paths stay network-first; auth and version checks are never intercepted', async () => {
  const worker = await startWorker('network-paths', releaseA);
  await worker.install();
  await worker.activate();
  worker.fetches.length = 0;

  const profile = await worker.request('/profiles/ada');
  assert.equal(await profile?.text(), '<p>/profiles/ada</p>');
  assert.deepEqual(worker.fetches.map((request) => new URL(request.url).pathname), ['/profiles/ada']);
  for (const path of ['/sitemap.xml', '/robots.txt', '/no-such-page']) {
    worker.fetches.length = 0;
    await worker.request(path);
    assert.equal(worker.fetches.length, 1, `${path} must ask the network`);
  }

  for (const path of ['/__/auth/action?mode=verifyEmail', '/_app/version.json', '/profiles/ada.json']) {
    assert.equal(await worker.request(path, path.startsWith('/__') ? 'navigate' : 'cors'), undefined, path);
  }

  worker.setOffline(true);
  assert.equal(await (await worker.request('/profiles/ada'))?.text(), releaseA.shell, 'offline profile falls back to the shell');
});

test('install refuses a shell that references chunks outside its own precache', async () => {
  const worker = await startWorker('mismatched-shell', {
    ...releaseA,
    shell: `${releaseA.shell}<link rel="modulepreload" href="/_app/immutable/chunks/from-another-release.js">`,
  });
  await assert.rejects(worker.install(), /from-another-release\.js/);
  assert.deepEqual([...worker.caches.keys()], [], 'the half-filled cache is dropped');
});

test('install revalidates the shell and manifest but reuses HTTP-cached hashed chunks and static icons', async () => {
  const worker = await startWorker('revalidate', {
    ...releaseA,
    files: ['/manifest.json', '/icons/icon-192.png', '/robots.txt', '/.DS_Store', '/social/profile-card.jpg'],
  });
  await worker.install();
  const modes = Object.fromEntries(worker.fetches.map((request) => [new URL(request.url).pathname, request.cache ?? 'default']));
  assert.equal(modes['/'], 'no-cache');
  assert.equal(modes['/manifest.json'], 'no-cache');
  assert.equal(modes['/icons/icon-192.png'], 'default');
  assert.equal(modes['/_app/immutable/chunks/a.js'], 'default');
  assert.equal(modes['/robots.txt'], undefined);
  assert.equal(modes['/.DS_Store'], undefined);
  assert.equal(modes['/social/profile-card.jpg'], undefined);
});

test('activation keeps only its own release; a waiting worker takes over only when the page asks', async () => {
  const worker = await startWorker('next-release', releaseA, ['book-tracker-previous', 'unrelated-cache']);
  await worker.install();
  await worker.message('something-else');
  assert.equal(worker.skippedWaiting(), 0);
  const client = await readFile(new URL('../src/lib/app-update.ts', import.meta.url), 'utf8');
  const message = client.match(/const SKIP_WAITING = '([^']+)'/)?.[1];
  assert.ok(message, 'app-update.ts names its skip-waiting message');
  await worker.message(message);
  assert.equal(worker.skippedWaiting(), 1);
  await worker.activate();
  assert.deepEqual([...worker.caches.keys()].sort(), ['book-tracker-next-release', 'unrelated-cache']);
});

test('a transient caches.open failure falls back to the network and is not permanently cached', async () => {
  const worker = await startWorker('cache-open-retry', releaseA);
  await worker.install();
  await worker.activate();
  const realOpen = globalThis.caches.open;
  let failOnce = true;
  globalThis.caches.open = async (key: string) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('storage busy');
    }
    return realOpen.call(globalThis.caches, key);
  };
  try {
    // First asset request hits the transient open error and falls back to network.
    worker.fetches.length = 0;
    const first = await worker.request('/_app/immutable/chunks/a.js', 'cors');
    assert.equal(await first?.text(), 'network /_app/immutable/chunks/a.js');
    assert.equal(worker.fetches.length, 1);

    // Next request retries caches.open() and serves from the precache without network.
    worker.fetches.length = 0;
    const second = await worker.request('/_app/immutable/chunks/a.js', 'cors');
    assert.equal(await second?.text(), 'network /_app/immutable/chunks/a.js');
    assert.equal(worker.fetches.length, 0);
  } finally {
    globalThis.caches.open = realOpen;
  }
});
