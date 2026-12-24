import { build, files, version } from '$service-worker';

declare const self: ServiceWorkerGlobalScope;
const serviceWorker = self;
const CACHE_PREFIX = 'book-tracker-';
const CACHE = `${CACHE_PREFIX}${version}`;
const APP_SHELL = '/';
const REVALIDATED_STATIC_FILES = new Set([APP_SHELL, '/manifest.json']);
const EXCLUDED_STATIC_PREFIXES = ['/social/'];
const EXCLUDED_STATIC_FILES = new Set(['/robots.txt', '/.DS_Store']);
// Replaced at build time (sync-profile-shell.ts) with hashed assets that belong
// exclusively to /admin/** and /profiles/** routes so ordinary users do not
// download unreachable admin/public-profile chunks during SW install.
const EXCLUDED_BUILD_ASSETS: readonly string[] = ['__SW_EXCLUDED_BUILD_ASSETS__'];
const EXCLUDED_BUILD_SET = new Set(EXCLUDED_BUILD_ASSETS);
const precacheBuild = build.filter((path) => !EXCLUDED_BUILD_SET.has(path));
const precacheFiles = files.filter(
  (path) => !EXCLUDED_STATIC_FILES.has(path)
    && !path.endsWith('/.DS_Store')
    && !EXCLUDED_STATIC_PREFIXES.some((prefix) => path.startsWith(prefix)),
);
const PRECACHE_ASSETS = [...new Set([...precacheBuild, ...precacheFiles, APP_SHELL])];
const PRECACHE_SET = new Set(PRECACHE_ASSETS);
// Sent by src/lib/app-update.ts when the page is about to load the new
// version anyway (a navigation after `updated` turned true).
const SKIP_WAITING = 'book-tracker:skip-waiting';

const BYPASS_PATHS = [
  '/api',
  '/__/auth',
  '/__/firebase',
  '/functions',
  '/firebase'
];

// The client-rendered routes (every src/routes page except /profiles/**,
// which the profile renderer serves with an inline profile and a crawler
// snapshot). A navigation here is answered from this worker's own cached
// shell without touching the network: a cold launch from the home screen
// paints from cache however weak the signal is. tests/pwa.test.ts walks
// src/routes so a new route cannot silently fall back to network-first.
// Anything else — /profiles/**, /sitemap.xml, static files, unknown paths —
// stays network-first.
const APP_ROUTE = /^\/(?:|to-read|finished|me|authors|isbns|books\/[^/]+|admin(?:\/[^/]+)*)$/;
// Only a production build has a route-agnostic shell: adapter-static's SPA
// fallback (index.html) hydrates whatever route the URL names. Under
// `vite dev`, `build` is empty and "/" is server-rendered as the Reading
// page, so a cached "/" would hydrate as Reading on every route; the dev
// worker therefore stays network-first.
const SHELL_FIRST = build.length > 0;

// The shell and this worker's chunks are one unit: the shell is cached by the
// same install that caches the chunks it references, so it can only ever
// load chunks this cache holds. A new release reaches the page through the
// worker update lifecycle (src/lib/app-update.ts), never by refreshing the
// shell in place, which would pair a new shell with old chunks.
function shellAssetPaths(html: string): string[] {
  return [...new Set(html.match(/\/_app\/immutable\/[^"'`\s)]+/g) ?? [])];
}

async function precache(): Promise<void> {
  const cache = await caches.open(CACHE);
  // Hashed chunks and static icons may come from the browser HTTP cache (same
  // bytes across releases). The shell and manifest are revalidated: an
  // HTTP-cached shell from an older release would reference chunks this
  // worker never cached.
  await cache.addAll(
    PRECACHE_ASSETS.map((path) => (REVALIDATED_STATIC_FILES.has(path) ? new Request(path, { cache: 'no-cache' }) : path))
  );
  const shell = await cache.match(APP_SHELL);
  if (shell === undefined) throw new Error('App shell missing from the precache after addAll.');
  const missing = shellAssetPaths(await shell.text()).filter((path) => !PRECACHE_SET.has(path));
  // A shell from a different deployment than this worker's build list (a
  // release landing mid-install). Failing the install keeps the previous
  // worker and its consistent cache; the browser retries on its next update
  // check.
  if (SHELL_FIRST && missing.length > 0) {
    cachePromise = undefined;
    await caches.delete(CACHE);
    throw new Error(`App shell references assets this worker did not precache: ${missing.join(', ')}`);
  }
}

let cachePromise: Promise<Cache> | undefined;
function openCache(): Promise<Cache> {
  if (cachePromise === undefined) {
    cachePromise = caches.open(CACHE).catch((error: unknown) => {
      cachePromise = undefined;
      throw error;
    });
  }
  return cachePromise;
}

async function cachedShell(): Promise<Response | undefined> {
  try {
    return await (await openCache()).match(APP_SHELL);
  } catch {
    return undefined;
  }
}

serviceWorker.addEventListener('install', (event) => {
  event.waitUntil(precache());
});

// Activation, whether after the last old page closed or on SKIP_WAITING from
// one page handing over, deletes the previous release's cache and claims
// every open page. The installed iPhone app has one window, so the page that
// asked is the only one. A second browser tab still running the previous
// release is now served by this worker, which neither caches nor answers
// that release's lazy route chunks: they pass through to the network, and
// load only because Pages still serves them (cloudflare/carry-over.ts keeps
// one release back in every upload). A tab two releases behind gets Pages'
// HTML fallback for its chunks and needs a reload.
serviceWorker.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => serviceWorker.clients.claim())
  );
});

serviceWorker.addEventListener('message', (event) => {
  if (event.data === SKIP_WAITING) event.waitUntil(serviceWorker.skipWaiting());
});

serviceWorker.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (
    request.method !== 'GET' ||
    url.origin !== serviceWorker.location.origin ||
    BYPASS_PATHS.some((path) => url.pathname === path || url.pathname.startsWith(`${path}/`))
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    if (SHELL_FIRST && APP_ROUTE.test(url.pathname)) {
      event.respondWith(cachedShell().then((cached) => cached ?? fetch(request)));
      return;
    }
    event.respondWith(
      fetch(request).then(
        (response) => response,
        () => cachedShell().then((cached) => cached ?? Response.error())
      )
    );
    return;
  }

  if (PRECACHE_SET.has(url.pathname)) {
    event.respondWith(
      openCache()
        .then((cache) => cache.match(request))
        .then((cached) => cached ?? fetch(request), () => fetch(request))
    );
  }
});
