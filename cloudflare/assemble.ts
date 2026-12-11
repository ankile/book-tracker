// Assemble the Cloudflare Pages upload directory: the committed SvelteKit
// build in public/, the live release's /_app/immutable/ files the new build
// does not have (carry-over.ts explains why), and the worker (worker.ts with
// its types stripped — Pages advanced mode wants a plain _worker.js at the
// upload root — and HEAD's staged release key, see release-key.ts;
// cloudflare/activate.ts switches the same directory to the final key). .pages-dist/ is gitignored; the deploy runs wrangler from
// inside it so the repo's Firebase functions/ directory is never mistaken
// for Pages Functions.
//
// The carry-over crawl reads the renderer's rendered profile as well as the
// site. If an earlier release already left the renderer pointing at files
// Pages no longer has, that crawl fails; CARRY_OVER_SKIP_RENDERER=1 then
// carries the site's own release only, so the repairing release can ship.
import {execFileSync} from 'node:child_process';
import {access, cp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SITE} from '../release-check.ts';
import {crawlLiveRelease, IMMUTABLE_PREFIX, mergeCarriedFiles, rendererProfileUrl} from './carry-over.ts';
import {stagedRelease, withRelease} from './release-key.ts';
import {ORIGIN} from './worker.ts';

const root = new URL('../', import.meta.url);
const publicDir = new URL('public/', root);
const dist = new URL('.pages-dist/', root);
// Cloudflare Pages refuses an upload of more than 20,000 files.
const PAGES_FILE_LIMIT = 20_000;

await access(new URL('index.html', publicDir));
await access(new URL('_app/version.json', publicDir));
await rm(dist, {recursive: true, force: true});
await cp(publicDir, dist, {recursive: true, filter: (source) => !source.endsWith('.DS_Store')});

const immutableDir = new URL(`.${IMMUTABLE_PREFIX}`, dist);
const localImmutable = new Set(
  (await readdir(immutableDir, {recursive: true, withFileTypes: true}))
    .filter((entry) => entry.isFile())
    .map((entry) => IMMUTABLE_PREFIX + relative(fileURLToPath(immutableDir), join(entry.parentPath, entry.name)).split(sep).join('/')),
);

const roots = [`${SITE}/`, `${SITE}/service-worker.js`];
if (process.env.CARRY_OVER_SKIP_RENDERER === '1') {
  console.warn('carry-over: CARRY_OVER_SKIP_RENDERER=1, not carrying the renderer\'s shell');
} else {
  roots.push(await rendererProfileUrl(fetch, ORIGIN));
}

const carried = await crawlLiveRelease({
  fetchImpl: fetch,
  site: SITE,
  roots,
  hasLocally: (path) => localImmutable.has(path),
});
await mergeCarriedFiles(dist, carried);

const total = (await readdir(dist, {recursive: true, withFileTypes: true})).filter((entry) => entry.isFile()).length + 1;
if (total > PAGES_FILE_LIMIT) {
  throw new Error(`.pages-dist holds ${total} files; Pages accepts at most ${PAGES_FILE_LIMIT}`);
}

// release:guard has refused an uncommitted tree, so HEAD is what ships.
const release = stagedRelease(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim());
const workerSource = await readFile(new URL('worker.ts', import.meta.url), 'utf8');
await writeFile(new URL('_worker.js', dist), withRelease(stripTypeScriptTypes(workerSource, {mode: 'strip'}), release));
console.log(
  `assembled ${dist.pathname}: ${localImmutable.size} new immutable files, ` +
    `${carried.length} carried from the live release, ${total} files in all; worker release ${release}`,
);
