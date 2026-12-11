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
// have been rendered for that key (the renderer's echo, cached with the
// body: an edge cache that ignored the release query would serve one
// rendered for another key), and the profile must reference this commit's
// bundle: a render cached before the backend deploy finished would not.
//
// releaseTreeProblems() and threeggleEnvProblems() run before anything is
// deployed (release-guard.ts): a release ships the committed tree only, and
// any Functions dotenv file it ships must not misdirect Threeggle.
import {ORIGIN, RELEASE_HEADER, RENDERED_FOR_RELEASE_HEADER} from './cloudflare/worker.ts';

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
// release is the worker release key HEAD activates (its commit hash).
export async function verifyRelease(
  fetchImpl: typeof fetch,
  localShell: string,
  release: string,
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

  // What a visitor's direct load gets: the worker's edge-cached copy, read
  // through the live worker's release key, and rendered for that key.
  const releaseProblem = (response: Response, path: string): string[] => {
    const served = response.headers.get(RELEASE_HEADER);
    if (served !== release) {
      return [
        `the edge serves ${path} through worker release ${served ?? '(none)'}, not HEAD's ${release} — ` +
          (served === `${release}-staged` ? 'the release stopped before `npm run pages:activate`' : 'the site was not deployed from this commit'),
      ];
    }
    const renderedFor = response.headers.get(RENDERED_FOR_RELEASE_HEADER);
    return renderedFor === release ? [] : [
      `the edge serves ${path} rendered for release ${renderedFor ?? '(none)'}, not HEAD's ${release} — ` +
        (renderedFor === null
          ? 'the renderer does not echo the release it was asked for; the backend was not deployed from this commit'
          : 'the edge cache key ignores the upstream query string, so per-release cache keys do not isolate releases'),
    ];
  };
  const edge = await fetchImpl(`${endpoints.site}${profilePath}`);
  if (edge.status !== 200) {
    problems.push(`site answered ${edge.status} for ${profilePath}`);
  } else {
    problems.push(...releaseProblem(edge, profilePath));
    const edgePaths = immutableAssetPaths(await edge.text());
    if (edgePaths.join('\n') !== localPaths.join('\n')) {
      problems.push(
        `the edge serves a cached ${profilePath} whose shell differs from HEAD ` +
          `(edge: ${edgePaths.join(', ')}; HEAD: ${localPaths.join(', ')}) — ` +
          'a render cached before the backend deploy outlived it under this release\'s key',
      );
    }
  }
  const edgeSitemap = await fetchImpl(`${endpoints.site}/sitemap.xml`);
  if (edgeSitemap.status !== 200) {
    problems.push(`site answered ${edgeSitemap.status} for /sitemap.xml`);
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
