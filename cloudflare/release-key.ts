// The worker's release key (RELEASE in worker.ts), written into the
// assembled _worker.js. A release deploys Pages twice from one assembled
// directory: `pages:deploy` with the staged key, then, once the backend
// from the same commit is live, `pages:activate` with the final key.
//
// Why two keys: Pages goes live before the backend deploy finishes, and a
// profile requested in between is rendered by the previous renderer. Cached
// under the final key, that render would outlive the backend deploy by up
// to the five-minute edge TTL. Cached under the staged key, it is dropped
// the moment the activated worker goes live. Renders from either renderer
// boot in between, because the upload carries the previous release's
// bundle (carry-over.ts).
//
// The key is the commit, not _app/version.json: a release that changes
// only the renderer keeps the bundle and its version, and must still
// read through fresh entries.

const RELEASE_LINE = /^export const RELEASE\s*=\s*'([^'\n]*)';$/gm;
const COMMIT = /^[0-9a-f]{40}$/;

export function stagedRelease(commit: string): string {
  return `${finalRelease(commit)}-staged`;
}

export function finalRelease(commit: string): string {
  if (!COMMIT.test(commit)) throw new Error(`not a full commit hash: ${JSON.stringify(commit)}`);
  return commit;
}

function releaseLines(workerJs: string): RegExpMatchArray[] {
  const lines = [...workerJs.matchAll(RELEASE_LINE)];
  if (lines.length !== 1) {
    throw new Error(`the worker must declare RELEASE exactly once as a string literal; found ${lines.length}`);
  }
  return lines;
}

// The release key a worker source (types stripped) declares.
export function releaseOf(workerJs: string): string {
  return releaseLines(workerJs)[0][1];
}

// The worker source with its release key replaced.
export function withRelease(workerJs: string, release: string): string {
  if (!/^[0-9a-z-]+$/.test(release)) throw new Error(`unsafe release key: ${JSON.stringify(release)}`);
  releaseLines(workerJs);
  return workerJs.replace(RELEASE_LINE, `export const RELEASE = '${release}';`);
}
