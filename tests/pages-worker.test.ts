import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {afterEach, beforeEach, test} from 'node:test';

import worker, {
  AUTH_ACTION_ORIGIN,
  BASE_HEADERS,
  RENDERED_EDGE_CACHE,
  IMMUTABLE_CACHE_CONTROL,
  ORIGIN,
  PROFILE_CACHE_CONTROL,
  RELEASE,
  RELEASE_HEADER,
  RELEASE_PARAMETER,
  RENDERED_FOR_RELEASE_HEADER,
  SITEMAP_CACHE_CONTROL,
  cacheControlFor,
  isAuthActionPath,
  isRenderedPath,
  upstreamUrl,
} from '../cloudflare/worker.ts';

const SITE = 'https://book.ankile.com';

type Call = {url: string; init: RequestInit | undefined};

let originCalls: Call[];
let assetCalls: Request[];
let originHandler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
const realFetch = globalThis.fetch;

function env() {
  return {
    ASSETS: {
      fetch: async (request: Request) => {
        assetCalls.push(request);
        const path = new URL(request.url).pathname;
        if (path.startsWith('/_app/immutable/')) {
          return new Response('js', {headers: {'Content-Type': 'text/javascript', 'ETag': '"abc"'}});
        }
        // Pages serves index.html for unknown paths (SPA mode); the worker
        // must not care which asset came back.
        return new Response('<html>shell</html>', {headers: {'Content-Type': 'text/html; charset=utf-8'}});
      },
    },
  };
}

function run(path: string, init: RequestInit = {}) {
  return worker.fetch(new Request(`${SITE}${path}`, init), env());
}

function assertPolicy(response: Response, cacheControl: string) {
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (name === 'Cache-Control') continue;
    assert.equal(response.headers.get(name), value, name);
  }
  assert.equal(response.headers.get('Cache-Control'), cacheControl);
}

beforeEach(() => {
  originCalls = [];
  assetCalls = [];
  originHandler = () => new Response('<html>profile</html>', {
    status: 200,
    headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'from-origin', 'Vary': 'Accept-Encoding'},
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    originCalls.push({url, init});
    return originHandler(url, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('the path classifier mirrors the Hosting rewrite and header globs', () => {
  assert.equal(isRenderedPath('/sitemap.xml'), true);
  assert.equal(isRenderedPath('/profiles/lars'), true);
  assert.equal(isRenderedPath('/profiles/lars.json'), true);
  assert.equal(isRenderedPath('/profiles'), false);
  assert.equal(isRenderedPath('/sitemap.xml.bak'), false);
  assert.equal(isRenderedPath('/'), false);

  assert.equal(cacheControlFor('/sitemap.xml'), SITEMAP_CACHE_CONTROL);
  assert.equal(cacheControlFor('/profiles/lars'), PROFILE_CACHE_CONTROL);
  assert.equal(cacheControlFor('/_app/immutable/chunks/x.js'), IMMUTABLE_CACHE_CONTROL);
  assert.equal(cacheControlFor('/'), 'no-cache');
  assert.equal(cacheControlFor('/_app/version.json'), 'no-cache');
});

test('static paths come from the Pages bundle with the full header policy', async () => {
  const response = await run('/');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>shell</html>');
  assertPolicy(response, 'no-cache');
  assert.equal(response.headers.get(RELEASE_HEADER), null);
  assert.equal(assetCalls.length, 1);
  assert.equal(originCalls.length, 0);
});

test('immutable build chunks keep their long cache lifetime and upstream headers', async () => {
  const response = await run('/_app/immutable/chunks/x.js');
  assertPolicy(response, IMMUTABLE_CACHE_CONTROL);
  assert.equal(response.headers.get('ETag'), '"abc"');
  assert.equal(response.headers.get('Content-Type'), 'text/javascript');
});

test('a stale immutable URL that falls back to the shell is not cached as immutable', async () => {
  const response = await run('/_app/immutable/chunks/gone.js');
  // env().ASSETS only answers text/javascript for /_app/immutable/; force the shell path.
  assert.equal(response.headers.get('Cache-Control'), IMMUTABLE_CACHE_CONTROL);

  const shellEnv = {ASSETS: {fetch: async () => new Response('<html>shell</html>', {headers: {'Content-Type': 'text/html; charset=utf-8'}})}};
  const stale = await worker.fetch(new Request(`${SITE}/_app/immutable/chunks/gone.js`), shellEnv);
  assert.equal(stale.status, 200);
  assertPolicy(stale, 'no-cache');
});

test('a profile page is proxied to the renderer origin with the worker\'s release instead of the query string and with only safe request headers', async () => {
  const response = await run('/profiles/lars?x=1&release=chosen-by-visitor', {
    headers: {
      'Accept': 'text/html',
      'Accept-Encoding': 'br, gzip',
      'User-Agent': 'probe/1',
      'Cookie': 'session=secret',
      'Authorization': 'Bearer nope',
      'X-Forwarded-For': '203.0.113.9',
    },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>profile</html>');
  assertPolicy(response, PROFILE_CACHE_CONTROL);
  assert.equal(response.headers.get('Vary'), 'Accept-Encoding');
  assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(assetCalls.length, 0);

  assert.equal(originCalls.length, 1);
  const [call] = originCalls;
  // The renderer ignores the query string; dropping the visitor's makes
  // every ?cb= variant one edge cache entry instead of a billed renderer
  // miss. The worker's own release key is the only parameter: the visitor
  // cannot choose it either.
  assert.equal(RELEASE, 'unreleased');
  assert.equal(call.url, `${ORIGIN}/profiles/lars?release=unreleased`);
  assert.equal(response.headers.get(RELEASE_HEADER), RELEASE);
  assert.equal(call.init?.method, 'GET');
  assert.equal(call.init?.redirect, 'manual');
  assert.deepEqual((call.init as {cf?: unknown}).cf, RENDERED_EDGE_CACHE);
  const sent = call.init?.headers as Headers;
  assert.equal(sent.get('accept'), 'text/html');
  assert.equal(sent.get('accept-encoding'), 'br, gzip');
  assert.equal(sent.get('user-agent'), 'probe/1');
  assert.equal(sent.get('cookie'), null);
  assert.equal(sent.get('authorization'), null);
  assert.equal(sent.get('x-forwarded-for'), null);
});

test('profile JSON and the sitemap are proxied with their own cache lifetimes', async () => {
  const json = await run('/profiles/lars.json');
  assertPolicy(json, PROFILE_CACHE_CONTROL);
  assert.equal(originCalls.at(-1)?.url, `${ORIGIN}/profiles/lars.json?release=unreleased`);
  assert.equal(json.headers.get(RELEASE_HEADER), RELEASE);

  const sitemap = await run('/sitemap.xml');
  assertPolicy(sitemap, SITEMAP_CACHE_CONTROL);
  // The sitemap reads through the release key like a profile.
  assert.equal((await run('/sitemap.xml?cb=1')).status, 200);
  assert.equal(originCalls.at(-1)?.url, `${ORIGIN}/sitemap.xml?release=unreleased`);
  assert.equal(sitemap.headers.get(RELEASE_HEADER), RELEASE);
  assert.equal(assetCalls.length, 0);
});

// The renderer's echo is the only evidence of which key an edge-cached
// response was rendered for (release-check.ts), so the worker passes it
// through as the renderer (or the edge cache) gave it and never sets it.
test('the renderer\'s rendered-for-release echo passes through untouched, and the worker never adds one', async () => {
  originHandler = () => new Response('<html>profile</html>', {
    headers: {'Content-Type': 'text/html; charset=utf-8', [RENDERED_FOR_RELEASE_HEADER]: 'cached-under-another-key'},
  });
  for (const path of ['/profiles/lars', '/profiles/lars.json', '/sitemap.xml']) {
    const response = await run(`${path}?release=chosen-by-visitor`);
    assert.equal(response.headers.get(RENDERED_FOR_RELEASE_HEADER), 'cached-under-another-key', path);
    assert.equal(response.headers.get(RELEASE_HEADER), RELEASE, path);
  }
  originHandler = () => new Response('<html>profile</html>', {headers: {'Content-Type': 'text/html; charset=utf-8'}});
  assert.equal((await run('/profiles/lars')).headers.get(RENDERED_FOR_RELEASE_HEADER), null);
  assert.equal((await run('/')).headers.get(RENDERED_FOR_RELEASE_HEADER), null);
});

test('the worker and the renderer agree on the release parameter and the echo header', async () => {
  const renderer = await readFile(new URL('../functions/src/publicWeb.ts', import.meta.url), 'utf8');
  assert.equal(/export const RELEASE_PARAMETER = "([^"]+)";/.exec(renderer)?.[1], RELEASE_PARAMETER);
  assert.equal(/export const RENDERED_FOR_RELEASE_HEADER = "([^"]+)";/.exec(renderer)?.[1], RENDERED_FOR_RELEASE_HEADER);
  assert.equal(upstreamUrl('/sitemap.xml', 'k').search, `?${RELEASE_PARAMETER}=k`);
});

test('HEAD reaches the renderer as HEAD; other methods are refused without an origin call', async () => {
  const head = await run('/profiles/lars', {method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(originCalls.at(-1)?.init?.method, 'HEAD');

  const post = await run('/profiles/lars', {method: 'POST', body: 'x'});
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD');
  assertPolicy(post, 'no-store');
  assert.equal(originCalls.length, 1);
  assert.equal(assetCalls.length, 0);
});

test('the trailing-slash profile URL redirects permanently, as the Hosting redirect did', async () => {
  const response = await run('/profiles/lars/?utm=1');
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('Location'), `${SITE}/profiles/lars?utm=1`);
  assertPolicy(response, PROFILE_CACHE_CONTROL);
  assert.equal(originCalls.length, 0);
  assert.equal(assetCalls.length, 0);
});

test('multi-segment profile probes and bare /profiles/ return 404 at the edge without hitting the renderer', async () => {
  for (const path of ['/profiles/', '/profiles/lars/__data.json', '/profiles/lars/extra/path']) {
    const response = await run(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex', path);
    assert.equal(response.headers.get(RELEASE_HEADER), RELEASE, path);
    assertPolicy(response, PROFILE_CACHE_CONTROL);

    const head = await run(path, {method: 'HEAD'});
    assert.equal(head.status, 404, `HEAD ${path}`);
    assert.equal(await head.text(), '');
  }
  assert.equal(originCalls.length, 0);
  assert.equal(assetCalls.length, 0);
});

test('renderer errors pass through untouched instead of falling back to the SPA shell', async () => {
  originHandler = () => new Response('<html>missing</html>', {
    status: 404,
    headers: {'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex'},
  });
  const missing = await run('/profiles/nobody');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), '<html>missing</html>');
  assert.equal(missing.headers.get('X-Robots-Tag'), 'noindex');
  assertPolicy(missing, PROFILE_CACHE_CONTROL);

  originHandler = () => new Response('boom', {status: 500});
  const failed = await run('/profiles/lars');
  assert.equal(failed.status, 500);
  assert.equal(assetCalls.length, 0);
});

test('an unreachable renderer fails closed with a 503, never the shell', async () => {
  originHandler = () => {
    throw new TypeError('fetch failed');
  };
  const response = await run('/profiles/lars');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '30');
  assert.match(await response.text(), /unavailable/);
  assertPolicy(response, 'no-store');
  assert.equal(assetCalls.length, 0);
});

test('Firebase email-action links on our domain hop to the Hosting domain with the query string intact', async () => {
  // Exactly what Auth puts in a verification email, with the action URL set
  // to book.ankile.com — every parameter must reach the hosted page.
  const query = '?mode=verifyEmail&oobCode=_fFeVG80o3e7X-nky&apiKey=AIzaSyExample&continueUrl=https%3A%2F%2Fbook.ankile.com%2F&lang=en';
  const response = await run(`/__/auth/action${query}`);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), `${AUTH_ACTION_ORIGIN}/__/auth/action${query}`);
  assert.equal(AUTH_ACTION_ORIGIN, 'https://book-tracker-d8f24.web.app');
  // A single-use code must never be served from a cache, on either side.
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (name !== 'Cache-Control') assert.equal(response.headers.get(name), value, name);
  }
  assert.equal(assetCalls.length, 0);
  assert.equal(originCalls.length, 0);

  // The whole reserved Auth namespace hops (the SDK handler lives there too),
  // but nothing that merely resembles it.
  assert.equal((await run('/__/auth/handler?apiKey=x')).status, 302);
  assert.equal(isAuthActionPath('/__/auth/action'), true);
  assert.equal(isAuthActionPath('/__/auth/'), true);
  assert.equal(isAuthActionPath('/__/authx'), false);
  assert.equal(isAuthActionPath('/__/auth'), false);
  assert.equal(isAuthActionPath('/auth/action'), false);
  const shell = await run('/__/authx');
  assert.equal(shell.status, 200);
  assert.equal(assetCalls.length, 1);
});

test('the upstream URL is the path plus the given release key, whatever the path looks like', () => {
  assert.equal(upstreamUrl('/profiles/ada', 'abc-staged').toString(), `${ORIGIN}/profiles/ada?release=abc-staged`);
  assert.equal(upstreamUrl('/sitemap.xml').toString(), `${ORIGIN}/sitemap.xml?release=unreleased`);
  assert.equal(upstreamUrl('/profiles/a%3Frelease%3Dx', 'k').toString(), `${ORIGIN}/profiles/a%3Frelease%3Dx?release=k`);
});

test('rendered responses are edge-cached for the old CDN lifetimes and errors never are', () => {
  assert.deepEqual(RENDERED_EDGE_CACHE, {
    cacheEverything: true,
    cacheTtlByStatus: {'200-299': 300, '400-403': -1, '404': 60, '405-499': -1, '500-599': -1},
  });
});

test('the header policy is the retired firebase.json Hosting policy, pinned literally', () => {
  assert.deepEqual(BASE_HEADERS, {
    'Cache-Control': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy':
      'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  });
  assert.equal(IMMUTABLE_CACHE_CONTROL, 'public, max-age=31536000, immutable');
  assert.equal(PROFILE_CACHE_CONTROL, 'public, max-age=60, s-maxage=300');
  assert.equal(SITEMAP_CACHE_CONTROL, 'public, max-age=300, s-maxage=300');
  assert.equal(ORIGIN, 'https://publicweb-juiumzbyrq-ew.a.run.app');
});

test('rendered failures are never given a positive cache lifetime', async () => {
  for (const status of [400, 403, 405, 429, 500, 503, 504]) {
    originHandler = () => new Response('unavailable', {status, headers: {'Cache-Control': 'no-store', 'Retry-After': '10'}});
    const response = await run('/profiles/ada');
    assertPolicy(response, 'no-store');
    assert.equal(response.headers.get('Retry-After'), '10');
  }
  assert.equal(RENDERED_EDGE_CACHE.cacheTtlByStatus['500-599'], -1);
});

test('worker-generated renderer failures and method errors are not cacheable', async () => {
  originHandler = async () => {throw new Error('unreachable');};
  assertPolicy(await run('/profiles/ada'), 'no-store');
  assertPolicy(await run('/profiles/ada', {method: 'POST'}), 'no-store');
});

test('a failed HEAD proxy returns headers without an error body', async () => {
  originHandler = async () => {throw new Error('unreachable');};
  const response = await run('/profiles/ada', {method: 'HEAD'});
  assert.equal(response.status, 503);
  assertPolicy(response, 'no-store');
  assert.equal(await response.text(), '');
});
