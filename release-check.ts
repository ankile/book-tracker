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
// the backend deploy shipped, and then the same profile through the edge,
// which shows what visitors get: the edge keeps a rendered profile for five
// minutes, so after a release it must have been purged (purgeEdgeCache) for
// that read to match.
//
// releaseTreeProblems(), threeggleEnvProblems() and edgePurgeTokenProblems()
// run before anything is deployed (release-guard.ts): a release ships the
// committed tree only, any Functions dotenv file it ships must not misdirect
// Threeggle, and the purge after the deploys must be able to run.
import {ORIGIN} from './cloudflare/worker.ts';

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

// Returns the problems found; an empty list means the release is consistent.
export async function verifyRelease(
  fetchImpl: typeof fetch,
  localShell: string,
  endpoints: ReleaseEndpoints = LIVE,
): Promise<string[]> {
  const problems: string[] = [];
  const localPaths = immutableAssetPaths(localShell);

  const sitemap = await fetchImpl(`${endpoints.origin}/sitemap.xml`);
  if (sitemap.status !== 200) {
    return [`renderer sitemap answered ${sitemap.status}`];
  }
  const [profilePath] = sitemapProfilePaths(await sitemap.text());
  if (profilePath === undefined) {
    return ['renderer sitemap lists no public profile to check'];
  }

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

  // What a visitor's direct load gets: the worker's edge-cached copy.
  const edge = await fetchImpl(`${endpoints.site}${profilePath}`);
  if (edge.status !== 200) {
    problems.push(`site answered ${edge.status} for ${profilePath}`);
  } else {
    const edgePaths = immutableAssetPaths(await edge.text());
    if (edgePaths.join('\n') !== localPaths.join('\n')) {
      problems.push(
        `the edge serves a cached ${profilePath} whose shell differs from HEAD ` +
          `(edge: ${edgePaths.join(', ')}; HEAD: ${localPaths.join(', ')}) — purge the edge cache (npm run pages:purge)`,
      );
    }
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

// The Cloudflare zone of book.ankile.com.
export const ZONE_ID = 'b09d8f9b48b4e7e05387c439c8bf4c53';

// Purge the zone's edge cache. Everything, not a /profiles/ prefix: the
// worker caches a rendered profile under its renderer subrequest URL (the
// run.app host, see RENDERED_EDGE_CACHE in cloudflare/worker.ts), not under
// book.ankile.com, so a prefix or URL purge on the site host would miss it.
// The rest of the cache is immutable assets and costs one refetch each.
// Any non-success answer throws: a release whose purge failed still serves
// the previous release's profile pages for up to five minutes.
export async function purgeEdgeCache(fetchImpl: typeof fetch, token: string, zoneId: string = ZONE_ID): Promise<void> {
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({purge_everything: true}),
  });
  const body = await response.text();
  const parsed: unknown = response.headers.get('content-type')?.includes('json') ? JSON.parse(body) : null;
  const success = typeof parsed === 'object' && parsed !== null && 'success' in parsed && parsed.success === true;
  if (response.status !== 200 || !success) {
    throw new Error(`edge cache purge failed: ${response.status} ${body.slice(0, 500)}`);
  }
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
// endpoint. One that sets THREEGGLE_LOCAL_MODE, or a THREEGGLE_API_URL that
// production would refuse, breaks every timer call at runtime while every
// other check passes, so it refuses the release. Mirrors the production
// branch of threeggleEndpoint(). A missing file (null) is fine.
export function threeggleEnvProblems(envSource: string | null, name: string): string[] {
  if (envSource === null) return [];
  const values = new Map<string, string>();
  for (const line of envSource.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) return [`${name} has a line that is not KEY=VALUE: ${trimmed}`];
    values.set(trimmed.slice(0, separator).trim(), trimmed.slice(separator + 1).trim().replace(/^(["'])(.*)\1$/, '$2'));
  }
  if (values.has('THREEGGLE_LOCAL_MODE')) return [`${name} sets THREEGGLE_LOCAL_MODE, which production refuses`];
  const configured = values.get('THREEGGLE_API_URL');
  if (configured === undefined) return [];
  if (!URL.canParse(configured)) return [`${name} sets THREEGGLE_API_URL to a value that is not a URL: ${configured}`];
  const url = new URL(configured);
  if (
    url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    url.pathname !== '/api/time-tracking/v1' || url.hostname === 'localhost' || url.hostname === '[::1]' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
  ) {
    return [`${name} sets THREEGGLE_API_URL to ${configured}; production needs a public https endpoint ending in /api/time-tracking/v1`];
  }
  return [];
}

// `npm run release` purges the edge (purge-edge.ts) only after both
// deploys; a missing token found there leaves both sides live and the edge
// serving the previous release's profiles. release-guard.ts checks it first.
export function edgePurgeTokenProblems(token: string | undefined): string[] {
  return token === undefined || token === ''
    ? ['CLOUDFLARE_API_TOKEN is not set; the release cannot purge the edge cache after deploying']
    : [];
}
