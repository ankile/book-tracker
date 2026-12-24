// Cloudflare Pages worker for book.ankile.com (SEC-067, hardening-queue
// step 16). Replaces firebase.json's Hosting block: static assets come from
// the Pages bundle (env.ASSETS), /profiles/** and /sitemap.xml are proxied
// to the publicweb Cloud Run service, and every response carries the same
// header policy Hosting used to add. cloudflare/assemble.ts strips the types
// (node:module stripTypeScriptTypes) into .pages-dist/_worker.js; the unit
// tests import this file directly.

export const ORIGIN = 'https://publicweb-juiumzbyrq-ew.a.run.app';

// The release this worker belongs to: the commit it was deployed from, with
// a "-staged" suffix until the backend from the same commit is live. The
// assembly writes it in (cloudflare/release-key.ts); the source keeps a
// placeholder for the unit tests. Every renderer request carries it as a
// fixed query parameter, so each release, and each phase of one, reads
// through its own edge cache entries: entries cached under the previous
// key are never read again, and no purge (or Cloudflare API token) is
// needed. See `npm run release` in package.json for the order.
export const RELEASE: string = 'unreleased';
export const RELEASE_PARAMETER = 'release';
// Stamped on every rendered response so `npm run release:verify` can see
// which release key the live worker reads through.
export const RELEASE_HEADER = 'X-Release';
// Set by the renderer, never here: the release key the renderer was asked
// for (functions/src/publicWeb.ts). It is cached with the body, so on an
// edge hit it names the key the cached response was rendered for, which
// X-Release, stamped after the cache lookup, cannot. `npm run
// pages:activate` primes staged-key entries and `npm run release:verify`
// then requires both to be HEAD's final key; if the edge cache ignored the
// upstream query string, the primed entries would answer and they would
// differ (release-check.ts).
export const RENDERED_FOR_RELEASE_HEADER = 'X-Rendered-For-Release';

export interface PagesEnv {
  ASSETS: {fetch(request: Request): Promise<Response>};
}

// The header policy Firebase Hosting used to add for every path (its former
// `**` block); firebase.json now only describes the retired redirect site.
export const BASE_HEADERS: Readonly<Record<string, string>> & {'Cache-Control': string} = {
  'Cache-Control': 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
};
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

// Firebase Auth's hosted email-action page (verify-email and password-reset
// links land there) exists only on the project's Hosting domains: Hosting is
// retired to a redirect, but the reserved /__/ paths keep working on it. The
// action URL configured in Auth is https://book.ankile.com/__/auth/action so
// the link a user sees in the email is our domain; this hop delivers it to
// the page, query string verbatim (mode, oobCode, apiKey, continueUrl, lang).
// 302 and no-store: an oobCode is single-use and must never sit in a cache.
export const AUTH_ACTION_ORIGIN = 'https://book-tracker-d8f24.web.app';
const AUTH_ACTION_PREFIX = '/__/auth/';

export function isAuthActionPath(pathname: string): boolean {
  return pathname.startsWith(AUTH_ACTION_PREFIX);
}
export const PROFILE_CACHE_CONTROL = 'public, max-age=60, s-maxage=300';
export const SITEMAP_CACHE_CONTROL = 'public, max-age=300, s-maxage=300';

// Request headers worth passing to the renderer. Nothing else crosses:
// no cookies, no authorization, no client IP.
const FORWARDED_REQUEST_HEADERS: readonly string[] = [
  'accept',
  'accept-encoding',
  'accept-language',
  'if-modified-since',
  'if-none-match',
  'user-agent',
];

const PROFILE_PREFIX = '/profiles/';
const PROFILE_TRAILING_SLASH = /^\/profiles\/([^/]+)\/$/;

export function isRenderedPath(pathname: string): boolean {
  return pathname === '/sitemap.xml' || pathname.startsWith(PROFILE_PREFIX);
}

// Multi-segment paths under /profiles/ (for example SvelteKit's /__data.json
// probes) and bare /profiles/ never match a publicweb route, so answering 404
// at the edge keeps them off Cloud Run without affecting single-segment
// /profiles/<username> or /profiles/<username>.json responses.
function isInvalidProfileSubpath(pathname: string): boolean {
  if (!pathname.startsWith(PROFILE_PREFIX)) return false;
  const rest = pathname.slice(PROFILE_PREFIX.length);
  return rest.length === 0 || rest.includes('/');
}

export function cacheControlFor(pathname: string): string {
  if (pathname === '/sitemap.xml') return SITEMAP_CACHE_CONTROL;
  if (pathname.startsWith('/profiles/')) return PROFILE_CACHE_CONTROL;
  if (pathname.startsWith('/_app/immutable/')) return IMMUTABLE_CACHE_CONTROL;
  return BASE_HEADERS['Cache-Control'];
}

// Pages answers an unknown path with the SPA shell (200 text/html). Hosting
// stamped that shell "immutable" under a stale /_app/immutable/ URL; here a
// shell is never immutable, whatever path produced it.
function servedTheShell(response: Response): boolean {
  const type = response.headers.get('Content-Type') ?? '';
  return type.startsWith('text/html');
}

function withPolicy(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(BASE_HEADERS)) headers.set(name, value);
  const cacheControl = cacheControlFor(pathname);
  const renderedFailure = isRenderedPath(pathname) && response.status >= 400 && response.status !== 404;
  headers.set(
    'Cache-Control',
    renderedFailure ? 'no-store' :
      cacheControl === IMMUTABLE_CACHE_CONTROL && servedTheShell(response) ? BASE_HEADERS['Cache-Control'] : cacheControl,
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function textResponse(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {'Content-Type': 'text/plain; charset=utf-8', ...extra},
  });
}

// Edge cache for rendered responses. Cloudflare only caches worker
// subrequests for static file extensions by default, so without this every
// profile request reaches Cloud Run (cf-cache-status DYNAMIC — the state
// the migration briefly shipped). These TTLs reproduce the s-maxage the
// old Hosting CDN honoured: a hot profile is served from the edge for five
// minutes with no renderer or Firestore work, a miss (404) for one minute,
// and an error is never cached. Firestore edits therefore take up to five
// minutes to show publicly, as before.
export const RENDERED_EDGE_CACHE = {
  cacheEverything: true,
  cacheTtlByStatus: {'200-299': 300, '400-403': -1, '404': 60, '405-499': -1, '500-599': -1},
} as const;

interface EdgeCachedRequestInit extends RequestInit {
  cf: typeof RENDERED_EDGE_CACHE;
}

// The renderer routes on the path alone and ignores the query string, so
// the client's query is dropped here: every ?cb=… variant of a profile URL
// shares one edge cache entry, and cache-busting cannot force renderer work
// (SEC-067's remaining billed-miss vector). The one parameter sent is the
// worker's own release, fixed per deployment, so a visitor cannot choose it.
export function upstreamUrl(pathname: string, release: string = RELEASE): URL {
  const upstream = new URL(pathname, ORIGIN);
  upstream.searchParams.set(RELEASE_PARAMETER, release);
  return upstream;
}

// Fail closed: a renderer outage is a 503 with no caching, never the SPA
// shell (a crawler must not index the shell under a profile URL).
async function renderedResponse(request: Request, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return textResponse(405, 'Method not allowed.\n', {Allow: 'GET, HEAD'});
  }
  if (isInvalidProfileSubpath(url.pathname)) {
    return textResponse(404, request.method === 'HEAD' ? '' : 'Not found.\n', {'X-Robots-Tag': 'noindex'});
  }
  const upstream = upstreamUrl(url.pathname);
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const init: EdgeCachedRequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    cf: RENDERED_EDGE_CACHE,
  };
  try {
    return await fetch(upstream, init);
  } catch {
    return textResponse(503, request.method === 'HEAD' ? '' : 'Profile renderer unavailable.\n', {'Retry-After': '30'});
  }
}

const worker = {
  async fetch(request: Request, env: PagesEnv): Promise<Response> {
    const url = new URL(request.url);
    if (isAuthActionPath(url.pathname)) {
      const target = new URL(url.pathname + url.search, AUTH_ACTION_ORIGIN);
      const hop = withPolicy(Response.redirect(target.toString(), 302), url.pathname);
      hop.headers.set('Cache-Control', 'no-store');
      return hop;
    }
    const trailing = PROFILE_TRAILING_SLASH.exec(url.pathname);
    if (trailing !== null) {
      const target = new URL(`/profiles/${trailing[1]}${url.search}`, url);
      return withPolicy(Response.redirect(target.toString(), 301), url.pathname);
    }
    if (isRenderedPath(url.pathname)) {
      const rendered = withPolicy(await renderedResponse(request, url), url.pathname);
      rendered.headers.set(RELEASE_HEADER, RELEASE);
      return rendered;
    }
    return withPolicy(await env.ASSETS.fetch(request), url.pathname);
  },
};

export default worker;
