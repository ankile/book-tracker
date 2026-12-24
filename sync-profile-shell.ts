import {mkdir, readFile, writeFile} from 'node:fs/promises';

const sourceUrl = new URL('./public/index.html', import.meta.url);
const assetsUrl = new URL('./functions/assets/', import.meta.url);
const targetUrl = new URL('profile-shell.html', assetsUrl);
const serviceWorkerUrl = new URL('./public/service-worker.js', import.meta.url);
const manifestUrl = new URL('./.svelte-kit/output/client/.vite/manifest.json', import.meta.url);
const appRouterUrl = new URL('./.svelte-kit/generated/client-optimized/app.js', import.meta.url);

const markers = [
  '<title data-shell-title>Personal Book Tracker</title>',
  'data-shell-description',
  '<meta data-profile-head-slot content="" />',
  '<div id="profile-snapshot-slot"></div>',
];

const shell = (await readFile(sourceUrl, 'utf8')).replace(/[\t ]+$/gm, '');
for (const marker of markers) {
  const matches = shell.split(marker).length - 1;
  if (matches !== 1) {
    throw new Error(`public/index.html must contain ${marker} exactly once; found ${matches}`);
  }
}

await mkdir(assetsUrl, {recursive: true});
await writeFile(sourceUrl, shell);
await writeFile(targetUrl, shell);

// Trim unreachable /admin/** and /profiles/** chunks out of the service
// worker's precache list so ordinary readers never download admin code or
// public-profile-only chunks during SW install. Only files that appear
// solely inside /admin/** or /profiles/** closures are excluded; anything
// shared with any app route stays precached.
interface ManifestChunk {
  file: string;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
}
const manifest: Record<string, ManifestChunk> = JSON.parse(await readFile(manifestUrl, 'utf8'));
const appRouter = await readFile(appRouterUrl, 'utf8');
// Match full route lines including nested layout node lists such as
// `"/admin": [4,[2]]` so every layout and page node index is extracted.
const routeMatches = [...appRouter.matchAll(/"([^"]+)": \[([^\n]+)\],?/g)];

const keptRouteKeys = new Set<string>();
const excludedRouteKeys = new Set<string>();
for (const key of Object.keys(manifest)) {
  if (manifest[key].file.startsWith('_app/immutable/entry/')) keptRouteKeys.add(key);
}
// Root layout (0) and error template (1) are shared by every route.
for (const sharedNode of ['0', '1']) {
  const key = `.svelte-kit/generated/client-optimized/nodes/${sharedNode}.js`;
  if (manifest[key]) keptRouteKeys.add(key);
}
for (const [, route, rawNodes] of routeMatches) {
  const isExcludedRoute = route === '/admin' || route.startsWith('/admin/') || route.startsWith('/profiles/');
  const target = isExcludedRoute ? excludedRouteKeys : keptRouteKeys;
  for (const [, node] of rawNodes.matchAll(/\b(\d+)\b/g)) {
    const key = `.svelte-kit/generated/client-optimized/nodes/${node}.js`;
    if (manifest[key]) target.add(key);
  }
}

const appRouterKey = '.svelte-kit/generated/client-optimized/app.js';
function collectReachableFiles(roots: Iterable<string>): Set<string> {
  const visited = new Set<string>();
  const files = new Set<string>();
  const visit = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    files.add(`/${chunk.file}`);
    for (const css of chunk.css ?? []) files.add(`/${css}`);
    for (const imp of chunk.imports ?? []) visit(imp);
    // Do not follow app.js's lazy map to every route node; those are seeded
    // explicitly above so /admin/** and /profiles/** stay separated.
    if (key !== appRouterKey) {
      for (const dyn of chunk.dynamicImports ?? []) visit(dyn);
    }
  };
  for (const root of roots) visit(root);
  return files;
}

const keptFiles = collectReachableFiles(keptRouteKeys);
for (const shellPath of shell.match(/\/_app\/immutable\/[^"'`\s)]+/g) ?? []) {
  keptFiles.add(shellPath);
}
const excludedOnlyFiles = [...collectReachableFiles(excludedRouteKeys)]
  .filter((file) => !keptFiles.has(file))
  .sort();

const swSource = await readFile(serviceWorkerUrl, 'utf8');
const singleSentinel = "'__SW_EXCLUDED_BUILD_ASSETS__'";
const doubleSentinel = '"__SW_EXCLUDED_BUILD_ASSETS__"';
const sentinel = swSource.includes(doubleSentinel) ? doubleSentinel : singleSentinel;
if (swSource.split(sentinel).length - 1 !== 1) {
  throw new Error('public/service-worker.js must contain __SW_EXCLUDED_BUILD_ASSETS__ exactly once');
}
const replacement = excludedOnlyFiles.map((file) => JSON.stringify(file)).join(',');
await writeFile(serviceWorkerUrl, swSource.replace(sentinel, replacement));
