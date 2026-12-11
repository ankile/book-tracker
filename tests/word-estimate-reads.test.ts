import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readEdition,
  WORD_ESTIMATE_REFRESH_MS,
  wordEstimateRefreshDue,
} from '../src/lib/firebase/wordEstimateReads.ts';

interface FakeSnapshot { source: 'cache' | 'server' | 'server-offline' }
const MISS = new Error('not in the local cache');

function sources(cached: boolean, online = true) {
  const calls: string[] = [];
  return {
    calls,
    sources: {
      cache: async (): Promise<FakeSnapshot> => {
        calls.push('cache');
        if (!cached) throw MISS;
        return { source: 'cache' };
      },
      server: async (): Promise<FakeSnapshot> => {
        calls.push('server');
        return { source: online ? 'server' : 'server-offline' };
      },
      servedFromCache: (snapshot: FakeSnapshot) => snapshot.source !== 'server',
      missingFromCache: (error: unknown) => error === MISS,
    },
  };
}

test('between refreshes a cached edition costs no server read', async () => {
  const { calls, sources: s } = sources(true);
  const read = await readEdition(false, s);
  assert.deepEqual(calls, ['cache']);
  assert.deepEqual(read, { snapshot: { source: 'cache' }, fromServer: false });
});

test('an edition missing from the cache is read from the server', async () => {
  const { calls, sources: s } = sources(false);
  const read = await readEdition(false, s);
  assert.deepEqual(calls, ['cache', 'server']);
  assert.equal(read.fromServer, true);
});

test('a refresh skips the cache, so a new estimate replaces a cached edition', async () => {
  const { calls, sources: s } = sources(true);
  const read = await readEdition(true, s);
  assert.deepEqual(calls, ['server']);
  assert.equal(read.fromServer, true);
  // Offline the server read answers from the cache and does not count.
  const offline = sources(true, false);
  assert.equal((await readEdition(true, offline.sources)).fromServer, false);
});

test('any other cache failure is not mistaken for a miss', async () => {
  const broken = new Error('broken');
  const { sources: s } = sources(true);
  await assert.rejects(readEdition(false, { ...s, cache: async () => { throw broken; } }), broken);
});

test('a refresh is due once a day, and whenever the stamp is unusable', () => {
  const now = 1_800_000_000_000;
  assert.equal(wordEstimateRefreshDue(null, now), true);
  assert.equal(wordEstimateRefreshDue('garbage', now), true);
  assert.equal(wordEstimateRefreshDue(String(now + 60_000), now), true);
  assert.equal(wordEstimateRefreshDue(String(now - WORD_ESTIMATE_REFRESH_MS + 1), now), false);
  assert.equal(wordEstimateRefreshDue(String(now - WORD_ESTIMATE_REFRESH_MS), now), true);
  assert.equal(WORD_ESTIMATE_REFRESH_MS, 24 * 60 * 60 * 1000);
});
