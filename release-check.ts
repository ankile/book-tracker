// Release checks. verifyRelease() runs after a release: the public profile
// renderer and the Cloudflare Pages site must agree on the app bundle. The
// two are released separately (`npm run pages:deploy`, then the Firebase
// CLI) but are coupled: the renderer serves a shell synchronised from the
// site build. On 2026-09-21 a Pages-only release left the live renderer
// pointing at /_app/immutable/entry/*.js files the site no longer had;
// Pages answered those URLs with the SPA shell (200 text/html), the browser
// refused it as a module script, and every direct load of a profile URL
// was blank for three days. verifyRelease() reports that state as a
// failure. It reads the renderer through its own origin, which shows what
// the backend deploy shipped, and then the same profile and the sitemap
// through the edge, which shows what visitors get: the edge keeps a
// rendered response for five minutes, under a key that names the worker's
// release (cloudflare/release-key.ts). So the live worker must carry this
// commit's final key (`pages:activate` ran), the responses it serves must
// have been rendered for that key, and the profile must reference this
// commit's bundle: a render cached before the backend deploy finished
// would not.
//
// "Rendered for that key" is the renderer's echo (X-Rendered-For-Release),
// cached with the body. On an edge miss the renderer echoes whatever key it
// was asked for, so on a cold cache the echo proves nothing. The proof
// needs a staged-key entry for the same path already in the edge cache:
// primeStagedRelease(), run by `pages:activate` just before its upload,
// reads the profile and the sitemap through the staged worker twice each
// and requires the staged echo, which leaves such entries behind for the
// five-minute TTL. An edge cache that ignored the release query would then
// answer verifyRelease()'s final-key requests with those staged entries,
// and the echo would differ. Past the TTL nothing is left to collide with,
// so verifyRelease() fails when it reads the edge after the primed entries
// expire, and waits up to a minute for Pages to serve the activated worker
// before it reads.
//
// releaseTreeProblems() and threeggleEnvProblems() run before anything is
// deployed (release-guard.ts): a release ships the committed tree only, and
// any Functions dotenv file it ships must not misdirect Threeggle.
import {ORIGIN, RELEASE_HEADER, RENDERED_EDGE_CACHE, RENDERED_FOR_RELEASE_HEADER} from './cloudflare/worker.ts';

export const SITE = 'https://book.ankile.com';

// Every /_app/immutable/... URL a document references (module preloads,
// scripts, stylesheets), unique and sorted.
export function immutableAssetPaths(html: string): string[] {
  const paths = [...html.matchAll(/\/_app\/immutable\/[^"'`\\\s)]+/g)].map((match) => match[0]);
  return [...new Set(paths)].sort();
}

export function sitemapProfilePaths(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => new URL(match[1]).pathname)
    .filter((pathname) => pathname.startsWith('/profiles/'));
}

export interface ReleaseEndpoints {
  site: string;
  origin: string;
}

const LIVE: ReleaseEndpoints = {site: SITE, origin: ORIGIN};

// How long the edge keeps a rendered 200 (the worker's cacheTtlByStatus).
export const RENDERED_EDGE_TTL_MS = RENDERED_EDGE_CACHE.cacheTtlByStatus['200-299'] * 1000;
// How long verifyRelease() waits for Pages to serve the activated worker
// everywhere it reads, and how often it looks.
export const PROPAGATION_TIMEOUT_MS = 60_000;
export const PROPAGATION_POLL_MS = 5_000;

export interface ReleaseClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: ReleaseClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// What `pages:activate` primed: cloudflare/activate.ts writes it to this
// gitignored file in the repository root for `release:verify`.
export const PRIMING_FILE = '.release-priming.json';

export interface Priming {
  // HEAD's final key: the release the priming was done for.
  release: string;
  // The profile it primed; verifyRelease() reads the same one.
  profilePath: string;
  // The earliest the primed staged entries can leave the edge cache (ms
  // since the epoch).
  primedUntil: number;
}

// `pages:activate`, before it uploads the final key: the live edge must
// still be serving this release's staged worker (no other release shipped
// since `pages:deploy`), and its responses must be rendered for that
// staged key. Reads the sitemap and its first profile twice each through
// the edge, so each has a staged-key entry in the edge cache. Returns the
// problems (none: primed), the profile, the deadline to record
// (primedUntil, the earliest any entry the reads proved can expire) and
// the latest any entry the reads met can still be cached (clearedBy), and
// the paths whose second read missed after a first that hit (unproven).
export interface StagedPriming {
  problems: string[];
  profilePath: string | null;
  primedUntil: number;
  clearedBy: number;
  unproven: string[];
}

export async function primeStagedRelease(
  fetchImpl: typeof fetch,
  staged: string,
  site: string = SITE,
  now: () => number = REAL_CLOCK.now,
): Promise<StagedPriming> {
  const problems: string[] = [];
  let primedUntil = Infinity;
  let clearedBy = -Infinity;
  const unproven: string[] = [];
  const prime = async (path: string): Promise<string | null> => {
    let body: string | null = null;
    let firstHit = false;
    for (let read = 0; read < 2; read++) {
      const sentAt = now();
      const response = await fetchImpl(`${site}${path}`);
      const text = await response.text();
      const receivedAt = now();
      if (response.status !== 200) {
        problems.push(`the live edge answered ${response.status} for ${path}`);
        return null;
      }
      const served = response.headers.get(RELEASE_HEADER);
      if (served !== staged) {
        problems.push(
          `the live edge serves ${path} through worker release ${served ?? '(none)'}, not this release's staged ${staged} — ` +
            (served === staged.replace(/-staged$/, '')
              ? 'this release is already active'
              : 'the live site is not this release\'s `pages:deploy`: another release has shipped since, or it never ran; ' +
                'activating would replace that release\'s worker. Run `npm run release` from the commit that should be live'),
        );
        return null;
      }
      const renderedFor = response.headers.get(RENDERED_FOR_RELEASE_HEADER);
      if (renderedFor !== staged) {
        problems.push(
          `the live edge serves ${path} rendered for release ${renderedFor ?? '(none)'}, not the staged ${staged} it was read through — ` +
            (renderedFor === null
              ? 'the renderer does not echo the release it was asked for'
              : 'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases'),
        );
        return null;
      }
      // On this edge a hit carries an Age header (0 right after the store)
      // and a miss carries none. The first read may miss and store the
      // entry; the second must hit it, or the edge cached nothing and
      // there is nothing primed for verification to collide with.
      const ageHeader = response.headers.get('age');
      if (ageHeader === null) {
        if (read === 1 && !firstHit) {
          problems.push(
            `the edge did not cache ${path}: its second read through ${staged} carried no Age header, so it was ` +
              'not served from the edge cache and nothing is primed for `npm run release:verify` to prove against',
          );
          return null;
        }
        // A miss: the renderer's response was stored after the read was
        // sent, and no later than it arrived.
        primedUntil = Math.min(primedUntil, sentAt + RENDERED_EDGE_TTL_MS);
        clearedBy = Math.max(clearedBy, receivedAt + RENDERED_EDGE_TTL_MS);
        // After a first read that hit: that entry left the edge before this
        // read (it expired, was evicted, or another edge location answered),
        // so the edge does cache the path, but no hit has proven the entry
        // this miss stored. The hit's own bound may still lie minutes ahead
        // when the entry was evicted early, so the priming is made short
        // here, whatever that Age said, and activation primes again.
        if (firstHit) {
          primedUntil = Math.min(primedUntil, sentAt);
          unproven.push(path);
        }
      } else {
        // A hit: the entry was stored no earlier than Age before the read
        // was sent, plus the second Age truncates, and no later than Age
        // before the answer arrived.
        const age = Number(ageHeader);
        if (ageHeader.trim() === '' || !Number.isInteger(age) || age < 0) throw new Error(`${path} answered Age ${ageHeader}`);
        primedUntil = Math.min(primedUntil, sentAt - (age + 1) * 1000 + RENDERED_EDGE_TTL_MS);
        clearedBy = Math.max(clearedBy, receivedAt - age * 1000 + RENDERED_EDGE_TTL_MS);
        if (read === 0) firstHit = true;
      }
      body ??= text;
    }
    return body;
  };

  const sitemap = await prime('/sitemap.xml');
  if (sitemap === null) return {problems, profilePath: null, primedUntil, clearedBy, unproven};
  const [profilePath] = sitemapProfilePaths(sitemap);
  if (profilePath === undefined) {
    return {problems: ['the live edge\'s sitemap lists no public profile to prime'], profilePath: null, primedUntil, clearedBy, unproven};
  }
  await prime(profilePath);
  return {problems, profilePath, primedUntil, clearedBy, unproven};
}

// How long the primed entries must still last when `pages:activate` hands
// over: its upload of the activated worker, then `release:verify`'s wait of
// up to PROPAGATION_TIMEOUT_MS for the edge to serve it, and its reads.
export const MIN_PRIMED_MS = 3 * 60_000;
// How many times activation primes before it gives up on fresh entries.
export const PRIME_ATTEMPTS = 3;
// How long past the entries' computed expiry activation waits before it
// primes again: the bound is a calculation, and the edge's eviction is not
// to the millisecond.
export const EXPIRY_SLACK_MS = 5_000;

// `pages:activate`'s priming: primeStagedRelease, until the entries it
// primed last at least MIN_PRIMED_MS. A staged-key entry another reader (a
// crawler fetching the sitemap, a visitor) stored minutes earlier is what
// the priming reads hit, and it may expire seconds after activation, before
// `release:verify` reads the edge. Activation then waits until every entry
// it read has expired, not only the short one: the other path's entry,
// stored by this priming or by another reader, would otherwise be the
// short one on the next attempt. Both paths then miss together and store
// fresh entries. It refuses after PRIME_ATTEMPTS short primings.
export async function primeForActivation(
  fetchImpl: typeof fetch,
  staged: string,
  site: string = SITE,
  clock: ReleaseClock = REAL_CLOCK,
  log: (line: string) => void = console.log,
): Promise<StagedPriming> {
  for (let attempt = 1; ; attempt++) {
    const primed = await primeStagedRelease(fetchImpl, staged, site, () => clock.now());
    if (primed.problems.length > 0) return primed;
    const left = primed.primedUntil - clock.now();
    if (left >= MIN_PRIMED_MS) return primed;
    // Why the priming is short: an entry a hit proved expires too soon, or
    // a path's entry left the edge between its reads and the one its second
    // read stored was never read back.
    const short = primed.unproven.length > 0
      ? primed.unproven.length === 1
        ? `the second read of ${primed.unproven[0]} missed after its first hit, so no staged entry it holds is proven`
        : `the second reads of ${primed.unproven.join(' and ')} missed after their first hits, so no staged entry they hold is proven`
      : `the staged entries primed for /sitemap.xml and ${primed.profilePath} last only ` +
        `${Math.max(0, Math.floor(left / 1000))} s more, under the ${MIN_PRIMED_MS / 1000} s \`npm run release:verify\` needs`;
    if (attempt === PRIME_ATTEMPTS) {
      return {
        ...primed,
        problems: [`after ${PRIME_ATTEMPTS} attempts ${short}; run \`npm run pages:activate && npm run release:verify\` again`],
      };
    }
    const wait = Math.max(0, primed.clearedBy - clock.now()) + EXPIRY_SLACK_MS;
    log(`${short}; waiting ${Math.ceil(wait / 1000)} s for every entry read to expire and priming again`);
    await clock.sleep(wait);
  }
}

// Returns the problems found; an empty list means the release is consistent.
// release is the worker release key HEAD activates (its commit hash);
// priming is what `pages:activate` primed for it.
export async function verifyRelease(
  fetchImpl: typeof fetch,
  localShell: string,
  release: string,
  priming: Priming,
  endpoints: ReleaseEndpoints = LIVE,
  clock: ReleaseClock = REAL_CLOCK,
): Promise<string[]> {
  if (priming.release !== release) {
    return [`pages:activate primed release ${priming.release}, not HEAD's ${release}; run \`npm run pages:activate\` from this commit`];
  }
  const problems: string[] = [];
  const localPaths = immutableAssetPaths(localShell);
  const profilePath = priming.profilePath;

  const rendered = await fetchImpl(`${endpoints.origin}${profilePath}`);
  if (rendered.status !== 200) {
    return [`renderer answered ${rendered.status} for ${profilePath}`];
  }
  const renderedPaths = immutableAssetPaths(await rendered.text());
  if (renderedPaths.join('\n') !== localPaths.join('\n')) {
    problems.push(
      'renderer serves a shell that differs from functions/assets/profile-shell.html at HEAD ' +
        `(renderer: ${renderedPaths.join(', ')}; HEAD: ${localPaths.join(', ')}) — the backend was not deployed from this commit`,
    );
  }

  // What a visitor's direct load gets: the worker's edge-cached copy, read
  // through the live worker's release key, and rendered for that key. Right
  // after activation Pages may still serve the staged worker for a moment:
  // read again until both come through the final key, for at most a minute.
  const readEdge = async (path: string) => {
    const response = await fetchImpl(`${endpoints.site}${path}`);
    return {response, receivedAt: clock.now(), body: await response.text()};
  };
  const waitStart = clock.now();
  let edge = await readEdge(profilePath);
  let edgeSitemap = await readEdge('/sitemap.xml');
  while (
    (edge.response.headers.get(RELEASE_HEADER) !== release || edgeSitemap.response.headers.get(RELEASE_HEADER) !== release) &&
    clock.now() - waitStart < PROPAGATION_TIMEOUT_MS
  ) {
    await clock.sleep(PROPAGATION_POLL_MS);
    edge = await readEdge(profilePath);
    edgeSitemap = await readEdge('/sitemap.xml');
  }

  const releaseProblem = ({response, receivedAt}: {response: Response; receivedAt: number}, path: string): string[] => {
    const served = response.headers.get(RELEASE_HEADER);
    if (served !== release) {
      return [
        `the edge serves ${path} through worker release ${served ?? '(none)'}, not HEAD's ${release}, ` +
          `${PROPAGATION_TIMEOUT_MS / 1000} s after verification started — ` +
          (served === `${release}-staged` ? 'the release stopped before `npm run pages:activate`' : 'the site was not deployed from this commit'),
      ];
    }
    const renderedFor = response.headers.get(RENDERED_FOR_RELEASE_HEADER);
    if (renderedFor !== release) {
      return [
        `the edge serves ${path} rendered for release ${renderedFor ?? '(none)'}, not HEAD's ${release} — ` +
          (renderedFor === null
            ? 'the renderer does not echo the release it was asked for; the backend was not deployed from this commit'
            : 'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases'),
      ];
    }
    return receivedAt < priming.primedUntil ? [] : [
      `the edge served ${path} at ${new Date(receivedAt).toISOString()}, after the staged entries \`pages:activate\` primed ` +
        `expired (${new Date(priming.primedUntil).toISOString()}): with nothing cached under the staged key, its ` +
        `${RENDERED_FOR_RELEASE_HEADER} cannot show that the edge cache keeps releases apart. ` +
        'Run `npm run release` again from this commit, and verification within five minutes of activation',
    ];
  };
  if (edge.response.status !== 200) {
    problems.push(`site answered ${edge.response.status} for ${profilePath}`);
  } else {
    problems.push(...releaseProblem(edge, profilePath));
    const edgePaths = immutableAssetPaths(edge.body);
    if (edgePaths.join('\n') !== localPaths.join('\n')) {
      problems.push(
        `the edge serves a cached ${profilePath} whose shell differs from HEAD ` +
          `(edge: ${edgePaths.join(', ')}; HEAD: ${localPaths.join(', ')}) — ` +
          'a render cached before the backend deploy outlived it under this release\'s key',
      );
    }
  }
  if (edgeSitemap.response.status !== 200) {
    problems.push(`site answered ${edgeSitemap.response.status} for /sitemap.xml`);
  } else {
    problems.push(...releaseProblem(edgeSitemap, '/sitemap.xml'));
  }

  const index = await fetchImpl(`${endpoints.site}/`);
  if (index.status !== 200) {
    problems.push(`site answered ${index.status} for /`);
    return problems;
  }
  const sitePaths = immutableAssetPaths(await index.text());
  if (sitePaths.join('\n') !== localPaths.join('\n')) {
    problems.push(
      'site serves a bundle that differs from public/index.html at HEAD ' +
        `(site: ${sitePaths.join(', ')}; HEAD: ${localPaths.join(', ')}) — the site was not deployed from this commit`,
    );
  }

  // The failure the incident produced: a path the renderer references that
  // Pages no longer has. Pages answers an unknown path with the SPA shell,
  // so a 200 with an HTML body is as much a failure as a 404.
  for (const path of renderedPaths) {
    const asset = await fetchImpl(`${endpoints.site}${path}`, {method: 'HEAD'});
    const type = asset.headers.get('content-type') ?? '';
    if (asset.status !== 200 || type.startsWith('text/html')) {
      problems.push(
        `renderer references ${path} but the site answers ${asset.status} ${type || '(no content-type)'} — ` +
          'direct profile loads cannot boot the app',
      );
    }
  }
  return problems;
}

// `git status --porcelain` of a tree a release may ship from: empty.
// Staged, unstaged and untracked (not ignored) changes all count; wrangler
// uploads the assembled build and `firebase deploy` uploads the working
// tree, so anything here would ship without being committed.
export function releaseTreeProblems(porcelain: string): string[] {
  const lines = porcelain.split('\n').filter((line) => line.length > 0);
  return lines.length === 0
    ? []
    : [`the working tree has uncommitted changes; commit or remove them before releasing:\n  ${lines.join('\n  ')}`];
}

// A Functions dotenv file the backend deploy ships (functions/.env,
// functions/.env.<project or alias>; gitignored, so release-guard.ts reads
// them from the checkout: `firebase deploy` uploads them whether or not git
// knows them). None is needed: threeggleEndpoint() in
// functions/src/threeggleTransport.ts defaults to Threeggle's production
// endpoint, and that default changes only in a reviewed commit. So a file
// that sets THREEGGLE_API_URL at all is refused, whatever it names: an
// unreviewed endpoint would receive the reader's Threeggle token and every
// timer write. THREEGGLE_LOCAL_MODE is refused too: production rejects it,
// breaking every timer call while every other check passes. A missing file
// (null) is fine.
export function threeggleEnvProblems(envSource: string | null, name: string): string[] {
  if (envSource === null) return [];
  const keys = new Set<string>();
  for (const line of envSource.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) return [`${name} has a line that is not KEY=VALUE: ${trimmed}`];
    keys.add(trimmed.slice(0, separator).trim());
  }
  const problems: string[] = [];
  if (keys.has('THREEGGLE_LOCAL_MODE')) problems.push(`${name} sets THREEGGLE_LOCAL_MODE, which production refuses`);
  if (keys.has('THREEGGLE_API_URL')) {
    problems.push(`${name} sets THREEGGLE_API_URL; production uses THREEGGLE_PRODUCTION_URL in functions/src/threeggleTransport.ts, changed only in a commit`);
  }
  return problems;
}

// `firebase deploy --force` (deploy:firestore, deploy:backend) deletes,
// without asking, every composite index and every field override (its TTL
// policy and per-field index settings included) that production has and
// firestore.indexes.json lacks: firebase-tools 15.24.0 sets shouldDeleteIndexes and
// shouldDeleteFields from --force (lib/firestore/api.js). A field override
// production keeps is patched to the file's version instead, which drops
// whatever per-field index or TTL policy the file leaves out. So
// `release-guard.ts --firestore-indexes`, the first step of `npm run
// release` and of both deploys, refuses a release while production holds
// anything the file does not.
//
// Both sides are the JSON `firebase firestore:indexes` prints (the file's
// shape). Normalised before comparing, as the CLI itself matches them:
// production lists a composite index's implicit trailing __name__ field
// (in the order of its last ordered field), which the file omits; it lists
// `ttl: false` on overrides whose file entry has no `ttl`; and an omitted
// apiScope, density or multikey is the API default.
export interface IndexFieldSpec {
  fieldPath: string;
  order?: string;
  arrayConfig?: string;
  vectorConfig?: unknown;
}

interface IndexOptions {
  queryScope: string;
  apiScope?: string;
  density?: string;
  multikey?: boolean;
  unique?: boolean;
}

export interface CompositeIndexSpec extends IndexOptions {
  collectionGroup: string;
  fields: IndexFieldSpec[];
}

export interface FieldIndexSpec extends IndexOptions {
  order?: string;
  arrayConfig?: string;
}

export interface FieldOverrideSpec {
  collectionGroup: string;
  fieldPath: string;
  ttl?: boolean;
  indexes: FieldIndexSpec[];
}

export interface IndexesSpec {
  indexes: CompositeIndexSpec[];
  fieldOverrides?: FieldOverrideSpec[];
}

// The defaults firebase-tools 15.24.0 assumes for a Standard edition
// database when either side omits the option (FirestoreApi.optional*Matches).
function indexOptions(index: IndexOptions): string {
  const apiScope = index.apiScope ?? 'ANY_API';
  const density = index.density ?? 'SPARSE_ALL';
  const multikey = index.multikey ?? false;
  const unique = index.unique ?? false;
  const extra = [
    apiScope === 'ANY_API' ? '' : ` apiScope ${apiScope}`,
    density === 'SPARSE_ALL' ? '' : ` density ${density}`,
    multikey ? ' multikey' : '',
    unique ? ' unique' : '',
  ];
  return extra.join('');
}

function fieldMode(field: {order?: string; arrayConfig?: string}): string {
  const mode = field.order ?? field.arrayConfig;
  if (mode === undefined) throw new Error(`index field without order or arrayConfig: ${JSON.stringify(field)}`);
  return mode;
}

// One line per composite index, the implicit __name__ suffix made explicit
// (FirestoreApi.processIndex): equal lines are the same index.
export function compositeIndexKey(index: CompositeIndexSpec): string {
  const fields = [...index.fields];
  if (fields.some((field) => field.vectorConfig !== undefined)) {
    throw new Error(`vector indexes are not compared: ${JSON.stringify(index)}`);
  }
  if (fields.at(-1)?.fieldPath !== '__name__') {
    const suffixOrder = fields.filter((field) => field.order !== undefined).at(-1)?.order ?? 'ASCENDING';
    fields.push({fieldPath: '__name__', order: suffixOrder});
  }
  const list = fields.map((field) => `${field.fieldPath} ${fieldMode(field)}`).join(', ');
  return `composite index ${index.collectionGroup} ${index.queryScope} (${list})${indexOptions(index)}`;
}

// What a field override holds, one line each: that the override exists,
// each per-field index it keeps, and its TTL policy. An omitted ttl is
// false.
export function fieldOverrideKeys(override: FieldOverrideSpec): string[] {
  const field = `${override.collectionGroup}.${override.fieldPath}`;
  return [
    `field override ${field}`,
    ...override.indexes.map((index) => `field override ${field}: ${fieldMode(index)} ${index.queryScope}${indexOptions(index)}`),
    ...(override.ttl === true ? [`field override ${field}: TTL policy`] : []),
  ];
}

function indexKeys(spec: IndexesSpec): Set<string> {
  return new Set([
    ...spec.indexes.map(compositeIndexKey),
    ...(spec.fieldOverrides ?? []).flatMap(fieldOverrideKeys),
  ]);
}

// What deploying the file over production would delete. The file may have
// more than production (an index the release creates); never less.
export function firestoreIndexDeletions(production: IndexesSpec, file: IndexesSpec): string[] {
  const kept = indexKeys(file);
  const lost = [...indexKeys(production)].filter((key) => !kept.has(key)).sort();
  return lost.length === 0 ? [] : [
    'production has Firestore indexes or field overrides that firestore.indexes.json lacks; ' +
      '`firebase deploy --force` would delete them. Add them to the file, or delete them in production first:\n  ' +
      lost.join('\n  '),
  ];
}
