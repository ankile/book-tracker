// Carry the live release's /_app/immutable/ files into the next Pages
// upload. Pages serves only the bundle it was last given, but a release is
// not atomic: while `firebase deploy` runs, the profile renderer still
// serves the previous shell, the edge keeps rendered profiles for five
// minutes, browsers for one more, and open tabs lazy-load route chunks of
// the bundle they booted with. Every one of those references a previous
// release's content-hashed file; without this they hit Pages' SPA fallback
// (200 text/html) and the page cannot boot.
//
// The previous release is read from the live site, not from local history,
// so a release from a fresh clean worktree carries the same files. The
// crawl starts at what the live site and renderer serve (the index, the
// service worker, whose precache list names the whole build, and a rendered
// profile) and follows every static, dynamic, preload-map and CSS url()
// reference inside the fetched files. Only files reachable from the live
// release are kept, so files carried into the previous upload drop out of
// the next one: an upload holds at most two releases.

import {mkdir, writeFile} from 'node:fs/promises';
import {sitemapProfilePaths} from '../release-check.ts';

export const IMMUTABLE_PREFIX = '/_app/immutable/';

// A quoted relative or root-relative file path (static `from "…"`, dynamic
// `import("…")`, Vite's __vite__mapDeps list, the service worker's precache
// list, an inline script body), or, in a stylesheet, a url() target, quoted or
// not.
const QUOTED_PATH = /["'`]((?:\.{1,2}\/|\/)[^"'`\s<>()]+\.[A-Za-z0-9]+)["'`]/g;
const CSS_URL = /url\(\s*["']?([^"')\s]+)["']?\s*\)/g;

// In an HTML document, only markup the browser loads from: href and src
// attributes, and the bodies of executable <script> elements. A rendered
// profile also carries reader data (book titles in the snapshot text, the
// profile-bootstrap and ld+json blocks), and a title that is exactly
// "/_app/immutable/x.js" must neither be fetched nor stop the release.
const HTML_ATTRIBUTE = /\s(?:href|src)\s*=\s*(["'])([^"']*)\1/gi;
const HTML_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const SCRIPT_TYPE = /\stype\s*=\s*["']?([^"'\s>]*)/i;
const EXECUTABLE_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript']);

// A document is HTML unless its path names a script, stylesheet or data
// file: the roots are the site index, the service worker and a rendered
// profile (/profiles/<name>, no extension).
function isHtmlPath(pathname: string): boolean {
  return !/\.(?:js|mjs|css|json|svg)$/.test(pathname);
}

function htmlReferences(source: string): string[] {
  const targets = [...source.matchAll(HTML_ATTRIBUTE)].map((match) => match[2]);
  for (const [, attributes, body] of source.matchAll(HTML_SCRIPT)) {
    const type = SCRIPT_TYPE.exec(attributes)?.[1].toLowerCase() ?? '';
    if (!EXECUTABLE_TYPES.has(type)) continue;
    targets.push(...[...body.matchAll(QUOTED_PATH)].map((match) => match[1]));
  }
  return targets;
}

// Every /_app/immutable/ path a fetched file references, resolved against
// the file's own path, unique and sorted. Absolute URLs to other hosts and
// data: URIs are not files of this site and are ignored.
export function referencedImmutablePaths(source: string, filePath: string): string[] {
  const base = new URL(filePath, 'https://site.invalid');
  const found = new Set<string>();
  const {pathname} = base;
  // url() is CSS syntax; in JavaScript `x.url(t)` is a call, not a file.
  const targets = isHtmlPath(pathname)
    ? htmlReferences(source)
    : (pathname.endsWith('.css') ? [QUOTED_PATH, CSS_URL] : [QUOTED_PATH])
      .flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
  for (const target of targets) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
    const resolved = new URL(target, base);
    if (resolved.origin !== base.origin) continue;
    if (resolved.pathname.startsWith(IMMUTABLE_PREFIX)) found.add(resolved.pathname);
  }
  return [...found].sort();
}

// The renderer's first public profile, the crawl root that carries the
// renderer's shell. Without one that shell cannot be carried; a repairing
// release that knows the renderer is broken skips it (cloudflare/assemble.ts).
export async function rendererProfileUrl(fetchImpl: typeof fetch, origin: string): Promise<string> {
  const skip = 'CARRY_OVER_SKIP_RENDERER=1 npm run release carries the site\'s own release only';
  const sitemap = await fetchImpl(`${origin}/sitemap.xml`);
  if (sitemap.status !== 200) throw new Error(`carry-over: renderer sitemap answered ${sitemap.status}; ${skip}`);
  const [profilePath] = sitemapProfilePaths(await sitemap.text());
  if (profilePath === undefined) {
    throw new Error(`carry-over: renderer sitemap lists no public profile to read the shell from; ${skip}`);
  }
  return `${origin}${profilePath}`;
}

export interface CarriedFile {
  path: string;
  body: Uint8Array;
}

export interface CrawlOptions {
  fetchImpl: typeof fetch;
  // Where /_app/immutable/ files are fetched from: the live Pages site.
  site: string;
  // Full URLs of the documents the live release serves.
  roots: readonly string[];
  // True when the new build already has this path. Names are content
  // hashes, so the file and everything it references are in the new
  // build: neither is fetched.
  hasLocally: (path: string) => boolean;
}

const TEXT_EXTENSIONS = /\.(?:js|mjs|css|html|json|svg)$/;

async function fetched(fetchImpl: typeof fetch, url: string): Promise<Response> {
  const response = await fetchImpl(url);
  if (response.status !== 200) {
    throw new Error(`carry-over: ${url} answered ${response.status}`);
  }
  // Pages answers an unknown path with the SPA shell (200 text/html).
  const type = response.headers.get('content-type') ?? '';
  if (new URL(url).pathname.startsWith(IMMUTABLE_PREFIX) && type.startsWith('text/html')) {
    throw new Error(
      `carry-over: ${url} answered with the application shell (${type}); ` +
        'the live release references a file Pages no longer has',
    );
  }
  return response;
}

// The live release's immutable files the new build does not contain.
// Throws when any referenced file cannot be fetched: a silent gap here is
// exactly the blank-profile failure this exists to prevent.
export async function crawlLiveRelease(options: CrawlOptions): Promise<CarriedFile[]> {
  const {fetchImpl, site, roots, hasLocally} = options;
  const queue: string[] = [];
  const seen = new Set<string>();
  const enqueue = (paths: string[]) => {
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (!hasLocally(path)) queue.push(path);
    }
  };

  for (const root of roots) {
    const response = await fetched(fetchImpl, root);
    enqueue(referencedImmutablePaths(await response.text(), new URL(root).pathname));
  }

  const carried: CarriedFile[] = [];
  while (queue.length > 0) {
    const batch = queue.splice(0, 8);
    const bodies = await Promise.all(batch.map(async (path) => {
      const response = await fetched(fetchImpl, new URL(path, site).toString());
      return {path, body: new Uint8Array(await response.arrayBuffer())};
    }));
    for (const file of bodies) {
      carried.push(file);
      if (TEXT_EXTENSIONS.test(file.path)) {
        enqueue(referencedImmutablePaths(new TextDecoder().decode(file.body), file.path));
      }
    }
  }
  if (roots.length > 0 && seen.size === 0) {
    throw new Error('carry-over: the live release references no /_app/immutable/ files; refusing to assume there is nothing to carry');
  }
  return carried.sort((a, b) => a.path.localeCompare(b.path));
}

// Write the carried files into the assembled upload directory. A carried
// path the new build also has would mean hasLocally lied; refuse rather
// than overwrite the new build's file.
export async function mergeCarriedFiles(dist: URL, files: readonly CarriedFile[]): Promise<void> {
  for (const file of files) {
    if (!file.path.startsWith(IMMUTABLE_PREFIX) || file.path.includes('/../')) {
      throw new Error(`carry-over: refusing to write ${file.path} outside ${IMMUTABLE_PREFIX}`);
    }
    const target = new URL(`.${file.path}`, dist);
    await mkdir(new URL('./', target), {recursive: true});
    await writeFile(target, file.body, {flag: 'wx'});
  }
}
