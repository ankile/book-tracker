import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

// Vite's build manifest: every chunk with its static imports, so the code a
// route loads before it can render is the static closure of its entries.
interface ManifestChunk { file: string; imports?: string[]; dynamicImports?: string[]; css?: string[]; isEntry?: boolean; name?: string; src?: string }
const manifest: Record<string, ManifestChunk> = JSON.parse(
  readFileSync('.svelte-kit/output/client/.vite/manifest.json', 'utf8')
);
const routeNodes = Object.fromEntries(
  [...readFileSync('.svelte-kit/generated/client-optimized/app.js', 'utf8').matchAll(/"([^"]+)": \[(\d+)/g)]
    .map(([, route, node]) => [route, `.svelte-kit/generated/client-optimized/nodes/${node}.js`])
);

function staticClosureKeys(keys: string[]): Set<string> {
  const seen = new Set<string>();
  const visit = (key: string) => {
    const chunk = manifest[key];
    assert.ok(chunk, `${key} is not in the build manifest`);
    if (seen.has(key)) return;
    seen.add(key);
    for (const imported of chunk.imports ?? []) visit(imported);
  };
  keys.forEach(visit);
  return seen;
}

function staticClosure(keys: string[]): string[] {
  return [...staticClosureKeys(keys)].map((key) => join('public', manifest[key].file));
}

// A chunk's stable name: its source path, or for a merged chunk (keyed by
// content hash) the name Rollup gave it.
const label = (key: string) => manifest[key].src ?? `chunk:${manifest[key].name}`;

const entryKeys = Object.keys(manifest).filter((key) => manifest[key].file.startsWith('_app/immutable/entry/'));
const rootLayout = '.svelte-kit/generated/client-optimized/nodes/0.js';
const gzipTotal = (files: string[]) => files.reduce((total, file) => total + gzipSync(readFileSync(file)).byteLength, 0);
const contains = (files: string[], marker: string) => files.some((file) => readFileSync(file, 'utf8').includes(marker));

const chunksDirectory = 'public/_app/immutable';
const javascriptFiles = readdirSync(chunksDirectory, { recursive: true })
  .filter((file): file is string => typeof file === 'string' && file.endsWith('.js'))
  .map((file) => join(chunksDirectory, file));

test('the production JavaScript bundle stays within its transfer budget', () => {
  const gzipSizes = javascriptFiles.map((file) => ({
    file: basename(file),
    bytes: gzipSync(readFileSync(file)).byteLength
  }));
  const totalBytes = gzipSizes.reduce((total, chunk) => total + chunk.bytes, 0);
  const largestChunk = gzipSizes.toSorted((a, b) => b.bytes - a.bytes)[0];

  // Budgets raised 230/145 -> 255/170 KiB when Firestore offline persistence
  // (persistentLocalCache) was enabled; it adds ~16 KiB to the Firestore chunk.
  // Total raised 255 -> 258 KiB for the authors entity (autocomplete
  // component + name utilities, ~1 KiB) — the old budget had <1 KiB headroom.
  // Total raised 258 -> 261 KiB for id-only author refs: the chips input
  // and client-side join fit inside the old budget (the legacy write path
  // they replaced paid for them), the ~2 KiB is the /authors management
  // route (rename/merge/sortName) and its author mutations.
  // Total raised 261 -> 268 KiB for public profiles: the anonymous
  // /profiles/<username> route, the Me page share card + payload sync, and
  // the profile Database methods (~4 KiB), plus ~3 KiB headroom.
  // Total raised 268 -> 275 KiB for profile handles + the all-time
  // heatmap: nine svelte-awesome icon paths, the links editor/renderer,
  // and the per-year grid stack (~5 KiB), plus ~2 KiB headroom.
  // Total raised 275 -> 290 KiB for the Me-page analytics: the session
  // stats module, hand-rolled bar/line chart primitives, and six section
  // components (speed, clock, cadence, in-progress, authors, records,
  // ~7 KiB), plus headroom.
  // Total raised 290 -> 292 KiB for signed-in app prefetch: the idle
  // lifecycle and dynamic prefetch entry add just under 1 KiB.
  // Total raised 292 -> 298 KiB for the strict TypeScript boundary work:
  // Firestore/API runtime decoders and explicit uncertain Toggl lifecycle
  // UI add 5.3 KiB compressed. These checks are executable validation,
  // not erased type annotations, so the transfer cost is intentional.
  // Total raised 298 -> 299 KiB for runtime validation of the server-owned
  // Toggl queue expiry field. The check adds under 0.1 KiB; the one-byte
  // headroom at 298 KiB could not accommodate a new persisted field safely.
  // Total raised 299 -> 303 KiB for the reviewed correctness fixes that keep
  // corrupt author/admin records repairable, surface authentication failures,
  // preserve offline reading writes, and serialize timer lifecycle claims.
  // A build at the prior budget-setting commit measures 298.0 KiB; the timer
  // claim work itself adds under 1 KiB and the complete reviewed set adds 3.9 KiB.
  // Total raised 303 -> 305 KiB for profile search opt-in: the owner-only
  // marker listener/decoder, two atomic write paths, and the Me-page switch
  // add 0.3 KiB compressed, with the remainder retained as explicit headroom.
  // Total raised 305 -> 324 KiB for shared works: catalog suggestions and
  // runtime decoders, the work/readers route, sharing controls, and the
  // admin curation route add 15.1 KiB compressed, with explicit headroom.
  // Total raised 324 -> 326 KiB when integrating the App Check monitoring
  // client from the current base; the merged production build is 324.7 KiB.
  // Total raised 326 -> 330 KiB for user-created catalog works: the create
  // request builder, response decoder and modal wiring add ~0.7 KiB, plus
  // headroom so the next field does not need a budget commit.
  // Master raised 305 -> 306 KiB for the explicit finishedAt in the same
  // period; the 330 KiB cap above already covers that stamp.
  // Total raised 330 -> 336 KiB for the live catalog console: the shared
  // scan (shared/catalogScan.ts, ~3 KiB compressed) now runs in the
  // operator's browser over listener stores, replacing the scan callable and
  // its response decoder; the build measures 333.8 KiB, the rest is headroom.
  // Total raised 336 -> 346 KiB for the console split into an overview and
  // one page per work and per author, with every operation in one dialog
  // (src/lib/components/admin, src/lib/utils/adminCatalogView.ts): two
  // routes and the dialog add 7.1 KiB compressed; the build measures
  // 343.1 KiB, the rest is headroom.
  // Total raised 346 -> 350 KiB for the tabbed overview: URL-backed tabs,
  // search, paging and filters plus the review-mark action add 3.2 KiB
  // compressed; the build measures 346.3 KiB, the rest is headroom.
  // Total raised 350 -> 356 KiB for languages: the shared language module
  // (codes, labels, ISBN groups), the work default and edition override in
  // the console and the add-book flow, and the carried copy on books add
  // 1.7 KiB compressed; the build measures 349.7 KiB, the rest is headroom.
  // Total raised 356 -> 370 KiB for direct time tracking: the shared wire
  // validators, revision-aware timer reader, IndexedDB recovery, and provider
  // settings/review UI bring the measured build to 368.1 KiB compressed.
  // The largest-chunk limit stays at 170 KiB; recovery is dynamically loaded.
  // Total raised 370 -> 390 KiB for the to-read plan (docs/to-read-plan.md):
  // the /to-read route chunk (queue with pointer and keyboard reorder,
  // summary, add/edit, start and estimate dialogs) is 14.4 KiB compressed
  // and loads only on that route; the shared chunks grow 4.9 KiB for the
  // plan stores, decoders, rank arithmetic, the catalog draft shared with
  // the add-book dialog, and the navigation entry. Measured 368.1 -> 387.4
  // KiB; the rest is headroom. No dependency was added.
  // Total raised 390 -> 400 KiB for the launch-path split (W4 perf audit):
  // the root layout no longer imports Auth, App Check, Firestore or the
  // add-book dialog, so Auth, Database and Functions code that used to share
  // one 38.6 KiB chunk now ship as separate chunks (each compressed on its
  // own), plus ~1.5 KiB of launch timing, update and recovery code. Measured
  // 388.7 -> 396.4 KiB. This sum is not a download any visitor makes: the
  // per-route budgets below bound what each kind of visitor actually loads.
  // Total raised 400 -> 410 KiB for the red-team fixes to that audit: timer
  // recovery (refused-start banner, stale-start rows, bounded receipt and
  // warm-up waits), the admin gate moved into the layout component, the
  // capped Firestore recovery and per-edition word-estimate stamps.
  // Measured 396.4 -> 400.2 KiB. No dependency was added.
  // The iPhone shell bridge (docs/ios-live-activity.md), merged from
  // master, fits under it: its timer mirror, registration and message
  // decoders load only inside the shell, and the Reading list's stop hook
  // adds a little elsewhere. Measured 400.2 -> 402.0 KiB.
  // Total raised 410 -> 420 KiB for the published profile's own upkeep:
  // the publisher that republishes from any page (its own lazily loaded
  // chunk; measured 402.0 -> 408.8 KiB, under the old limit) and the
  // reader's time zones (zone arithmetic, the zone list's store, decoder
  // and write; measured 408.8 -> 410.4 KiB). No dependency was added.
  // Total raised 420 -> 422 KiB for local performance telemetry in
  // launchReport() (recordPerf ring buffer plus timer start/stop,
  // word-estimates and history-listener lifecycle instrumentation; build
  // measures 420.3 KiB across all chunks). Per-route entry and
  // public-profile budgets are unchanged; no dependency was added.
  // Total raised 422 -> 426 KiB for the signed-out / split (Wave 2 perf
  // pass): separating firebase-core from firebase-firestore, lazily loading
  // ReadingHome on /, and dynamically importing functions.ts from timer code
  // adds ~3 KiB of per-chunk gzip framing across all chunks (measured 423.3
  // KiB) while cutting signed-out / from ~290+ KiB gz to 84.8 KiB gz.
  assert.ok(
    totalBytes <= 426 * 1024,
    `Expected at most 426 KiB of compressed JavaScript, received ${(totalBytes / 1024).toFixed(1)} KiB`
  );
  assert.ok(
    largestChunk.bytes <= 170 * 1024,
    `Largest compressed chunk is ${largestChunk.file} at ${(largestChunk.bytes / 1024).toFixed(1)} KiB`
  );
});

test('every route starts from a small shared entry that loads no Firebase service', () => {
  const files = staticClosure([...entryKeys, rootLayout]);
  const bytes = gzipTotal(files);
  // The root layout used to import Auth, App Check, Firestore and the
  // add-book dialog for every route: 274.3 KiB. Measured 38.8 KiB after the
  // split; AppShell loads the signed-in app separately.
  assert.ok(bytes <= 45 * 1024, `Shared entry is ${(bytes / 1024).toFixed(1)} KiB`);
  for (const marker of ['identitytoolkit.googleapis.com', 'recaptcha', 'firestore.googleapis.com']) {
    assert.ok(!contains(files, marker), `the shared entry loads ${marker}`);
  }
});

test('an anonymous public profile visit loads neither Auth nor App Check', () => {
  const profileNode = routeNodes['/profiles/[username]'];
  assert.ok(profileNode, 'profile route node not found');
  const files = staticClosure([...entryKeys, rootLayout, profileNode]);
  for (const marker of ['identitytoolkit.googleapis.com', 'recaptcha', 'firestore.googleapis.com']) {
    assert.ok(!contains(files, marker), `the public profile route loads ${marker}`);
  }
  // 294.7 KiB before the launch-path split, 239.9 KiB after it, and
  // 65.2 KiB once the profile decoders moved to
  // firebase/profileDecoders.ts, which imports nothing from Firestore.
  const bytes = gzipTotal(files);
  assert.ok(bytes <= 75 * 1024, `Public profile route is ${(bytes / 1024).toFixed(1)} KiB`);
});

test('the public profile route can reach only its known dynamic imports', () => {
  // The static closure above bounds what loads before the page renders; a
  // dynamic import run on every visit would load just the same but escape it.
  // SvelteKit's router (app.js) holds one lazy import per route node plus
  // the error template and loads only the matched route's. Beyond those the
  // closure may reach exactly two, both conditional: the root layout's
  // AppShell (signed-in routes only) and the profile page's Database owner
  // fallback (an owner whose profile the renderer did not inline). A new
  // entry here is code a profile visit can load: check it is conditional
  // before adding it.
  const appRouter = '.svelte-kit/generated/client-optimized/app.js';
  const closure = staticClosureKeys([...entryKeys, rootLayout, routeNodes['/profiles/[username]']]);
  const fromRouter = new Set<string>();
  const fromApp = new Set<string>();
  for (const key of closure) {
    for (const imported of manifest[key].dynamicImports ?? []) {
      (key === appRouter ? fromRouter : fromApp).add(label(imported));
    }
  }
  for (const imported of fromRouter) {
    assert.match(imported, /^\.svelte-kit\/generated\/(?:client-optimized\/nodes\/\d+|shared\/error-template)\.js$/);
  }
  assert.deepEqual([...fromApp].sort(), ['chunk:db', 'src/lib/components/AppShell.svelte']);
});

test('signed-out / loads neither Firestore nor Functions, and /finished loads no Functions', () => {
  const homeNode = routeNodes['/'];
  const finishedNode = routeNodes['/finished'];
  const appShellKey = Object.keys(manifest).find((key) => manifest[key].src === 'src/lib/components/AppShell.svelte');
  assert.ok(homeNode, 'home route node not found');
  assert.ok(finishedNode, 'finished route node not found');
  assert.ok(appShellKey, 'AppShell chunk not found');

  const signedOutHomeFiles = staticClosure([...entryKeys, rootLayout, homeNode, appShellKey]);
  for (const marker of ['firestore.googleapis.com', 'cloudfunctions.net', 'timetracking-accept']) {
    assert.ok(!contains(signedOutHomeFiles, marker), `signed-out / statically loads ${marker}`);
  }
  const signedOutBytes = gzipTotal(signedOutHomeFiles);
  assert.ok(signedOutBytes <= 95 * 1024, `Signed-out / static closure is ${(signedOutBytes / 1024).toFixed(1)} KiB`);

  const finishedFiles = staticClosure([...entryKeys, rootLayout, finishedNode]);
  for (const marker of ['cloudfunctions.net', 'timetracking-accept']) {
    assert.ok(!contains(finishedFiles, marker), `/finished statically loads ${marker}`);
  }
});

test('service worker precache keeps every app route closure and excludes admin/profile-only chunks', () => {
  const swSource = readFileSync('public/service-worker.js', 'utf8');
  assert.doesNotMatch(swSource, /__SW_EXCLUDED_BUILD_ASSETS__/, 'SW exclusion sentinel was replaced at build time');
  // Parse the excluded set emitted into the built service worker.
  const excludedMatch = /=\[("\/_app\/immutable\/[^\]]*)\],\w+=new Set\(/.exec(swSource);
  assert.ok(excludedMatch, 'service worker defines an excluded build asset set');
  const excludedPaths = new Set<string>(JSON.parse(`[${excludedMatch[1]}]`));
  assert.ok(excludedPaths.size >= 10, `expected admin/profile chunks excluded, got ${excludedPaths.size}`);

  const appRouterPath = '.svelte-kit/generated/client-optimized/app.js';
  const appRouter = readFileSync(appRouterPath, 'utf8');
  const fullRoutes = [...appRouter.matchAll(/"([^"]+)": \[([^\n]+)\],?/g)];
  const fullClosureAssets = (roots: Iterable<string>): Set<string> => {
    const visited = new Set<string>();
    const assets = new Set<string>();
    const visit = (key: string) => {
      if (visited.has(key)) return;
      visited.add(key);
      const chunk = manifest[key];
      if (!chunk) return;
      assets.add(`/${chunk.file}`);
      for (const css of chunk.css ?? []) assets.add(`/${css}`);
      for (const imp of chunk.imports ?? []) visit(imp);
      if (key !== appRouterPath) {
        for (const dyn of chunk.dynamicImports ?? []) visit(dyn);
      }
    };
    for (const root of roots) visit(root);
    return assets;
  };

  // Every non-admin, non-profile route closure (including nested layouts,
  // dynamic imports, and CSS) must remain precached.
  const keptRoots = new Set<string>([...entryKeys, rootLayout, '.svelte-kit/generated/client-optimized/nodes/1.js']);
  const excludedRouteNodeFiles = new Set<string>();
  for (const [, route, rawNodes] of fullRoutes) {
    const isExcluded = route === '/admin' || route.startsWith('/admin/') || route.startsWith('/profiles/');
    for (const [, node] of rawNodes.matchAll(/\b(\d+)\b/g)) {
      const key = `.svelte-kit/generated/client-optimized/nodes/${node}.js`;
      if (!manifest[key]) continue;
      if (isExcluded) excludedRouteNodeFiles.add(`/${manifest[key].file}`);
      else keptRoots.add(key);
    }
  }
  for (const assetPath of fullClosureAssets(keptRoots)) {
    assert.equal(excludedPaths.has(assetPath), false, `app route asset ${assetPath} was excluded from SW precache`);
  }
  // Every /admin/** (including its layout node) and /profiles/** route node must be excluded.
  assert.ok(excludedRouteNodeFiles.size >= 6, `expected admin/profile route nodes, got ${excludedRouteNodeFiles.size}`);
  for (const nodeFile of excludedRouteNodeFiles) {
    assert.equal(excludedPaths.has(nodeFile), true, `excluded route node ${nodeFile} was left in SW precache`);
  }
});
