// `npm run release:indexes`, a step of `npm run release` between
// `deploy:firestore` and `pages:deploy`: wait until every composite index
// in firestore.indexes.json is READY in production. `firebase deploy` only
// starts an index build, and the client `pages:deploy` publishes runs on
// every device that loads the site from then on: while an index it needs
// still builds, every query that needs it fails (surfaceRefusedStarts in
// src/lib/firebase/timeTracking.ts fails each recovery pass). So the
// indexes are deployed first, on their own, and the site waits for them. A declared
// index that production lacks, or one in any state but CREATING or READY
// (NEEDS_REPAIR), stops the release at once; CREATING keeps waiting, up to
// a deadline.
//
// `node release-indexes.ts --list` reads the states once and prints them,
// without waiting. Single-field overrides (fieldOverrides) are not checked.
//
// waitForIndexes takes the fetch implementation, an OAuth access token (the
// operator's Google Cloud CLI login, mintOperatorToken in migrate-lib.ts),
// a clock and a sleep, so its decisions are unit-tested without production.
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {PROJECT_ID, mintOperatorToken} from './migrate-lib.ts';

export const POLL_MS = 10_000;
export const TIMEOUT_MS = 20 * 60_000;

export interface IndexField {
  fieldPath: string;
  order?: string;
  arrayConfig?: string;
}

export interface DeclaredIndex {
  collectionGroup: string;
  queryScope: string;
  fields: IndexField[];
}

export interface ListedIndex {
  name: string;
  queryScope: string;
  fields: IndexField[];
  state: string;
}

export function indexesUrl(project: string): string {
  return `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/collectionGroups/-/indexes`;
}

function headers(token: string, project: string): Record<string, string> {
  // User credentials bill API calls to a quota project.
  return {Authorization: `Bearer ${token}`, 'x-goog-user-project': project};
}

export async function listIndexes(fetchImpl: typeof fetch, token: string, project: string): Promise<ListedIndex[]> {
  const indexes: ListedIndex[] = [];
  let pageToken = '';
  do {
    const url = new URL(indexesUrl(project));
    if (pageToken !== '') url.searchParams.set('pageToken', pageToken);
    const response = await fetchImpl(url, {headers: headers(token, project)});
    const body = await response.text();
    if (response.status !== 200) throw new Error(`Firestore index list answered ${response.status}: ${body.slice(0, 500)}`);
    const page = JSON.parse(body) as {indexes?: ListedIndex[]; nextPageToken?: string};
    indexes.push(...page.indexes ?? []);
    pageToken = page.nextPageToken ?? '';
  } while (pageToken !== '');
  return indexes;
}

// The API appends the implicit `__name__` tiebreaker to every composite
// index; firestore.indexes.json leaves it out. Compare without it.
function fieldsKey(fields: IndexField[]): string {
  const explicit = fields.at(-1)?.fieldPath === '__name__' ? fields.slice(0, -1) : fields;
  return explicit.map((field) => `${field.fieldPath} ${field.order ?? ''}${field.arrayConfig ?? ''}`).join(', ');
}

// .../collectionGroups/{group}/indexes/{id}
function collectionGroupOf(index: ListedIndex): string {
  const match = /\/collectionGroups\/([^/]+)\/indexes\/[^/]+$/.exec(index.name);
  if (match === null) throw new Error(`unexpected index name ${index.name}`);
  return match[1];
}

export function describeIndex(index: DeclaredIndex): string {
  return `${index.collectionGroup} (${index.queryScope}) [${fieldsKey(index.fields)}]`;
}

// Each declared index with its production state, or MISSING.
export function indexStates(declared: DeclaredIndex[], listed: ListedIndex[]): Array<{index: string; state: string}> {
  return declared.map((index) => {
    const matches = listed.filter((candidate) =>
      collectionGroupOf(candidate) === index.collectionGroup &&
      candidate.queryScope === index.queryScope &&
      fieldsKey(candidate.fields) === fieldsKey(index.fields));
    if (matches.length > 1) throw new Error(`${describeIndex(index)} matches ${matches.length} indexes: ${matches.map((match) => match.name).join(', ')}`);
    return {index: describeIndex(index), state: matches.length === 0 ? 'MISSING' : matches[0].state};
  });
}

export async function waitForIndexes(options: {
  fetch: typeof fetch;
  token: string;
  project: string;
  declared: DeclaredIndex[];
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  deadline: number;
  pollMs?: number;
  log: (line: string) => void;
}): Promise<void> {
  const pollMs = options.pollMs ?? POLL_MS;
  for (;;) {
    const states = indexStates(options.declared, await listIndexes(options.fetch, options.token, options.project));
    const broken = states.filter(({state}) => state !== 'READY' && state !== 'CREATING');
    if (broken.length > 0) {
      throw new Error(`Firestore indexes not deployable:\n- ${broken.map(({index, state}) => `${index}: ${state}`).join('\n- ')}`);
    }
    const building = states.filter(({state}) => state === 'CREATING');
    if (building.length === 0) {
      options.log(`all ${states.length} composite indexes READY`);
      return;
    }
    const remaining = options.deadline - options.now();
    if (remaining <= 0) {
      throw new Error(`Firestore indexes still CREATING at the deadline:\n- ${building.map(({index}) => index).join('\n- ')}`);
    }
    options.log(`${building.length} of ${states.length} composite indexes still CREATING ` +
      `(${Math.ceil(remaining / 1000)} s left): ${building.map(({index}) => index).join('; ')}`);
    await options.sleep(Math.min(pollMs, remaining));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(await readFile(new URL('./firestore.indexes.json', import.meta.url), 'utf8')) as {indexes: DeclaredIndex[]};
  const token = mintOperatorToken();
  if (process.argv.includes('--list')) {
    for (const {index, state} of indexStates(config.indexes, await listIndexes(fetch, token, PROJECT_ID))) {
      console.log(`${state.padEnd(12)} ${index}`);
    }
  } else {
    await waitForIndexes({
      fetch,
      token,
      project: PROJECT_ID,
      declared: config.indexes,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      deadline: Date.now() + TIMEOUT_MS,
      log: console.log,
    });
  }
}
