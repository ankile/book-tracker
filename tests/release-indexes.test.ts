import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {type DeclaredIndex, type IndexField, indexesUrl, waitForIndexes} from '../release-indexes.ts';

const PROJECT = 'book-tracker-d8f24';
const URL_BASE = indexesUrl(PROJECT);

// A fake Firestore Admin API: each request takes the next scripted reply.
function scripted(...replies: Array<{status?: number; body: unknown}>): typeof fetch & {urls: string[]; headers: Headers[]} {
  const urls: string[] = [];
  const headers: Headers[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    headers.push(new Headers(init?.headers));
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`unexpected request ${String(input)}`);
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(body, {status: reply.status ?? 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch & {urls: string[]; headers: Headers[]};
  impl.urls = urls;
  impl.headers = headers;
  return impl;
}

const asc = (fieldPath: string): IndexField => ({fieldPath, order: 'ASCENDING'});
const desc = (fieldPath: string): IndexField => ({fieldPath, order: 'DESCENDING'});

const REFUSED: DeclaredIndex = {
  collectionGroup: 'timeTrackingQueue',
  queryScope: 'COLLECTION',
  fields: [asc('errorCode'), asc('resolution'), asc('createdAt')],
};
const UPDATES: DeclaredIndex = {
  collectionGroup: 'updates',
  queryScope: 'COLLECTION_GROUP',
  fields: [asc('owner'), asc('type'), desc('createdAt')],
};

let ids = 0;
// As the API lists it: the group in the name, the implicit __name__ last.
function listed(index: DeclaredIndex, state: string, overrides: Partial<{fields: IndexField[]; queryScope: string; collectionGroup: string}> = {}) {
  const fields = overrides.fields ?? index.fields;
  return {
    name: `projects/${PROJECT}/databases/(default)/collectionGroups/${overrides.collectionGroup ?? index.collectionGroup}/indexes/CICAg${ids++}`,
    queryScope: overrides.queryScope ?? index.queryScope,
    fields: [...fields, {fieldPath: '__name__', order: fields.at(-1)?.order ?? 'ASCENDING'}],
    state,
    density: 'SPARSE_ALL',
  };
}

// A clock that only sleep advances.
function harness(fetchImpl: typeof fetch, declared: DeclaredIndex[], timeoutMs = 60_000) {
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const lines: string[] = [];
  const run = waitForIndexes({
    fetch: fetchImpl,
    token: 'tok',
    project: PROJECT,
    declared,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    deadline: clock + timeoutMs,
    pollMs: 10_000,
    log: (line) => lines.push(line),
  });
  return {run, sleeps, lines};
}

test('all declared indexes READY: one read, no wait', async () => {
  const api = scripted({body: {indexes: [listed(UPDATES, 'READY'), listed(REFUSED, 'READY')]}});
  const {run, sleeps, lines} = harness(api, [REFUSED, UPDATES]);
  await run;
  assert.deepEqual(sleeps, []);
  assert.deepEqual(lines, ['all 2 composite indexes READY']);
  assert.deepEqual(api.urls, [URL_BASE]);
  assert.equal(api.urls[0], 'https://firestore.googleapis.com/v1/projects/book-tracker-d8f24/databases/(default)/collectionGroups/-/indexes');
  assert.equal(api.headers[0].get('authorization'), 'Bearer tok');
  assert.equal(api.headers[0].get('x-goog-user-project'), PROJECT);
});

test('a CREATING index is polled until READY, naming it in each progress line', async () => {
  const api = scripted(
    {body: {indexes: [listed(UPDATES, 'READY'), listed(REFUSED, 'CREATING')]}},
    {body: {indexes: [listed(UPDATES, 'READY'), listed(REFUSED, 'CREATING')]}},
    {body: {indexes: [listed(UPDATES, 'READY'), listed(REFUSED, 'READY')]}},
  );
  const {run, sleeps, lines} = harness(api, [REFUSED, UPDATES]);
  await run;
  assert.deepEqual(sleeps, [10_000, 10_000]);
  assert.equal(lines.length, 3);
  for (const [line, left] of [[lines[0], 60], [lines[1], 50]] as const) {
    assert.equal(
      line,
      `1 of 2 composite indexes still CREATING (${left} s left): ` +
        'timeTrackingQueue (COLLECTION) [errorCode ASCENDING, resolution ASCENDING, createdAt ASCENDING]',
    );
  }
  assert.equal(lines[2], 'all 2 composite indexes READY');
});

test('a declared index production lacks stops at once', async () => {
  const api = scripted({body: {indexes: [listed(UPDATES, 'READY'), listed(REFUSED, 'CREATING', {collectionGroup: 'otherQueue'})]}});
  const {run, sleeps} = harness(api, [REFUSED, UPDATES]);
  await assert.rejects(run, /not deployable:\n- timeTrackingQueue \(COLLECTION\) \[errorCode ASCENDING, resolution ASCENDING, createdAt ASCENDING\]: MISSING$/);
  assert.deepEqual(sleeps, []);
});

test('a scope mismatch is a missing index', async () => {
  const api = scripted({body: {indexes: [listed(REFUSED, 'READY', {queryScope: 'COLLECTION_GROUP'})]}});
  await assert.rejects(harness(api, [REFUSED]).run, /: MISSING$/);
});

test('NEEDS_REPAIR stops at once, even while another index still builds', async () => {
  const api = scripted({body: {indexes: [listed(UPDATES, 'CREATING'), listed(REFUSED, 'NEEDS_REPAIR')]}});
  const {run, sleeps} = harness(api, [REFUSED, UPDATES]);
  await assert.rejects(run, /not deployable:\n- timeTrackingQueue .*: NEEDS_REPAIR$/);
  assert.deepEqual(sleeps, []);
});

test('an index still CREATING at the deadline fails the release after a last read', async () => {
  const creating = {body: {indexes: [listed(REFUSED, 'CREATING')]}};
  const api = scripted(creating, creating, creating, creating);
  const {run, sleeps, lines} = harness(api, [REFUSED], 25_000);
  await assert.rejects(run, /still CREATING at the deadline:\n- timeTrackingQueue \(COLLECTION\)/);
  // 10 + 10 + the 5 s left, then the read at the deadline.
  assert.deepEqual(sleeps, [10_000, 10_000, 5_000]);
  assert.equal(api.urls.length, 4);
  assert.equal(lines.length, 3);
});

test('the index list is read across pages', async () => {
  const api = scripted(
    {body: {indexes: [listed(UPDATES, 'READY')], nextPageToken: 'page-2'}},
    {body: {indexes: [listed(REFUSED, 'READY')]}},
  );
  await harness(api, [REFUSED, UPDATES]).run;
  assert.deepEqual(api.urls, [URL_BASE, `${URL_BASE}?pageToken=page-2`]);
});

test('the same fields in another order or direction are not the declared index', async () => {
  const wrongOrder = [asc('resolution'), asc('errorCode'), asc('createdAt')];
  const wrongDirection = [asc('errorCode'), asc('resolution'), desc('createdAt')];
  const arrayField = [asc('errorCode'), asc('resolution'), {fieldPath: 'createdAt', arrayConfig: 'CONTAINS'}];
  for (const fields of [wrongOrder, wrongDirection, arrayField]) {
    const api = scripted({body: {indexes: [listed(REFUSED, 'READY', {fields})]}});
    await assert.rejects(harness(api, [REFUSED]).run, /: MISSING$/, JSON.stringify(fields));
  }
  // An array-contains field matches only an array-contains declaration.
  const tags: DeclaredIndex = {collectionGroup: 'books', queryScope: 'COLLECTION', fields: [{fieldPath: 'tags', arrayConfig: 'CONTAINS'}, desc('createdAt')]};
  await harness(scripted({body: {indexes: [listed(tags, 'READY')]}}), [tags]).run;
});

test('a failed or malformed index read stops the release', async () => {
  await assert.rejects(
    harness(scripted({status: 403, body: {error: {message: 'denied'}}}), [REFUSED]).run,
    /Firestore index list answered 403[\s\S]*denied/,
  );
  await assert.rejects(harness(scripted({body: '<html>'}), [REFUSED]).run, SyntaxError);
});

// The client pages:deploy publishes queries the new indexes at once, so
// they are deployed (with the rules) and READY before the site goes live.
test('the release deploys the indexes and waits on them before it publishes the site', async () => {
  const scripts = (JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {scripts: Record<string, string>}).scripts;
  assert.equal(scripts['release:indexes'], 'node release-indexes.ts');
  assert.match(scripts.release, /npm run deploy:firestore && npm run release:indexes && npm run pages:deploy && /);
  assert.match(scripts['deploy:firestore'], / firebase deploy --only firestore --force$/);
  const steps = scripts.release.split(' && ');
  assert.equal(steps.filter((step) => /deploy|activate/.test(step))[0], 'npm run deploy:firestore');
});
