import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test, type Page } from '@playwright/test';

// The launch handover (src/lib/app-update.ts) against Chromium's real
// service worker lifecycle: the unit tests' fakes assume that `waiting` is
// set when the new worker reports `installed`, that the page survives the
// takeover, and that sessionStorage outlives location.reload(). Here a
// stand-in server serves a worker whose release the test switches; the
// worker answers every navigation with a page naming its own release, as
// the app's worker answers launches from its cached shell.

let bundle = '';
test.beforeAll(async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../src/lib/app-update.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'appUpdate',
    plugins: [{
      name: 'app-state',
      setup(builder) {
        builder.onResolve({ filter: /^\$app\/state$/ }, () => ({ path: 'app-state', namespace: 'stub' }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const updated = { current: false, check: async () => false };',
          loader: 'js',
        }));
      },
    }],
  });
  bundle = result.outputFiles[0].text;
});

type Release = { name: string; installMs: number; takesOver: boolean };

// The worker for a release: it installs after installMs, takes over when
// the page asks (unless takesOver is false), and answers navigations with
// the page for its release.
function workerScript(release: Release): string {
  return `
const RELEASE = ${JSON.stringify(release.name)};
self.addEventListener('install', (event) => {
  event.waitUntil(new Promise((resolve) => setTimeout(resolve, ${release.installMs})));
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  if (${release.takesOver} && event.data === 'book-tracker:skip-waiting') event.waitUntil(self.skipWaiting());
});
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(new Response(page(RELEASE), { headers: { 'content-type': 'text/html' } }));
});
${page.toString()}
`;
}

// The app's page: registers the worker and starts the launch handover.
function page(release: string): string {
  return `<!doctype html><title>${release}</title><p id="release">${release}</p><input id="field">
<script src="/app-update.js"></script>
<script>
  navigator.serviceWorker.register('/sw.js');
  appUpdate.loadNewReleaseAtLaunch();
</script>`;
}

async function serve(): Promise<{ origin: string; release: (next: Release) => void; close: () => Promise<void> }> {
  let current: Release = { name: 'A', installMs: 0, takesOver: true };
  const server: Server = createServer((request, response) => {
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      response.end(workerScript(current));
    } else if (request.url === '/app-update.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      response.end(bundle);
    } else {
      // A first visit, before any worker controls the page.
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      response.end(page(`network ${current.name}`));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    release: (next) => { current = next; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// Installs release A and loads the page under it, as an installed app
// that has run before.
async function installedOnA(page: Page, origin: string) {
  await page.goto(`${origin}/`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(page.locator('#release')).toHaveText('A');
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
}

const releaseOnPage = (page: Page) => page.locator('#release');
const waitingWorker = (page: Page) => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting !== null);

test('an untouched launch reloads into the release that finished installing behind it', async ({ page }) => {
  const server = await serve();
  try {
    await installedOnA(page, server.origin);
    server.release({ name: 'B', installMs: 1_000, takesOver: true });
    // The launch: A's worker answers at once; B installs behind it.
    await page.reload();
    await expect(releaseOnPage(page)).toHaveText('A');
    await expect(releaseOnPage(page)).toHaveText('B', { timeout: 10_000 });
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/sw\.js$/);
    expect(await waitingWorker(page)).toBe(false);
  } finally {
    await server.close();
  }
});

test('a launch the reader has already touched stays on its release when the new one finishes installing', async ({ page }) => {
  const server = await serve();
  try {
    await installedOnA(page, server.origin);
    server.release({ name: 'B', installMs: 1_500, takesOver: true });
    await page.reload();
    await expect(releaseOnPage(page)).toHaveText('A');
    await page.locator('#field').click();
    await page.keyboard.type('half-typed');
    await expect.poll(() => waitingWorker(page), { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(500);
    await expect(releaseOnPage(page)).toHaveText('A');
    await expect(page.locator('#field')).toHaveValue('half-typed');
  } finally {
    await server.close();
  }
});

test('a new worker that never takes over reloads the page once, not in a loop', async ({ page }) => {
  const server = await serve();
  try {
    await installedOnA(page, server.origin);
    server.release({ name: 'B', installMs: 0, takesOver: false });
    let loads = 0;
    page.on('load', () => { loads += 1; });
    await page.reload();
    // The handover waits 3 s for control, then reloads; A answers again,
    // with B still waiting, and this session does not hand over again.
    await expect.poll(() => loads, { timeout: 10_000 }).toBe(2);
    await page.waitForTimeout(4_000);
    expect(loads).toBe(2);
    await expect(releaseOnPage(page)).toHaveText('A');
    expect(await waitingWorker(page)).toBe(true);
  } finally {
    await server.close();
  }
});
