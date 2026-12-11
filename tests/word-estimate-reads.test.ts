import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EditionServerReads,
  readEdition,
  readTrackedEdition,
  WORD_ESTIMATE_REFRESH_MS,
} from '../src/lib/firebase/wordEstimateReads.ts';

interface FakeSnapshot { source: 'cache' | 'server' | 'server-offline' }
const MISS = new Error('not in the local cache');
const DENIED = new Error('permission-denied');
const UNAVAILABLE = new Error('unavailable');

function sources(cached: boolean, server: 'online' | 'offline' | 'denied' | 'unreachable' = 'online') {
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
        if (server === 'denied') throw DENIED;
        if (server === 'unreachable') throw UNAVAILABLE;
        return { source: server === 'online' ? 'server' : 'server-offline' };
      },
      servedFromCache: (snapshot: FakeSnapshot) => snapshot.source !== 'server',
      missingFromCache: (error: unknown) => error === MISS,
      denied: (error: unknown) => error === DENIED,
      unreachable: (error: unknown) => error === UNAVAILABLE,
    },
  };
}

const NOW = 1_800_000_000_000;
const DAY = WORD_ESTIMATE_REFRESH_MS;

test('between refreshes a cached edition costs no server read', async () => {
  const { calls, sources: s } = sources(true);
  const read = await readEdition(false, s);
  assert.deepEqual(calls, ['cache']);
  assert.deepEqual(read, { kind: 'read', snapshot: { source: 'cache' }, fromServer: false });
});

test('an edition missing from the cache is read from the server', async () => {
  const { calls, sources: s } = sources(false);
  const read = await readEdition(false, s);
  assert.deepEqual(calls, ['cache', 'server']);
  assert.deepEqual(read, { kind: 'read', snapshot: { source: 'server' }, fromServer: true });
});

test('a refresh skips the cache, so a new estimate replaces a cached edition', async () => {
  const { calls, sources: s } = sources(true);
  const read = await readEdition(true, s);
  assert.deepEqual(calls, ['server']);
  assert.deepEqual(read, { kind: 'read', snapshot: { source: 'server' }, fromServer: true });
  // Offline the server read answers from the cache and does not count.
  const offline = sources(true, 'offline');
  assert.deepEqual(await readEdition(true, offline.sources), {
    kind: 'read', snapshot: { source: 'server-offline' }, fromServer: false,
  });
});

test('a refused or unreachable server read is no estimate, told apart', async () => {
  assert.deepEqual(await readEdition(true, sources(true, 'denied').sources), { kind: 'denied' });
  assert.deepEqual(await readEdition(false, sources(false, 'unreachable').sources), { kind: 'unreachable' });
});

test('any other cache or server failure is not mistaken for a miss or a refusal', async () => {
  const broken = new Error('broken');
  const { sources: s } = sources(true);
  await assert.rejects(readEdition(false, { ...s, cache: async () => { throw broken; } }), broken);
  await assert.rejects(readEdition(true, { ...s, server: async () => { throw broken; } }), broken);
});

test('each edition is due once a day on its own stamp, and whenever the stamp is unusable', () => {
  const reads = new EditionServerReads(JSON.stringify({
    fresh: NOW - DAY + 1,
    expired: NOW - DAY,
    future: NOW + 60_000,
  }));
  assert.equal(reads.due('fresh', NOW), false);
  assert.equal(reads.due('expired', NOW), true);
  assert.equal(reads.due('future', NOW), true);
  assert.equal(reads.due('never-read', NOW), true);
  assert.equal(new EditionServerReads(null).due('fresh', NOW), true);
  assert.equal(DAY, 24 * 60 * 60 * 1000);
  // The stamps are ours alone: a corrupt store is a bug, not a miss.
  assert.throws(() => new EditionServerReads('[1]'), /not an object/);
  assert.throws(() => new EditionServerReads('{"a":"x"}'), /bad stamp for a/);
});

test('a server read stamps only its own edition; a later edition is refreshed on its own', async () => {
  const reads = new EditionServerReads(JSON.stringify({ old: NOW - 2 * DAY }));
  // The due edition goes to the server and is stamped.
  const first = sources(true);
  await readTrackedEdition(reads, 'old', NOW, first.sources);
  assert.deepEqual(first.calls, ['server']);
  assert.equal(reads.due('old', NOW + 1), false);
  // An edition first asked for later in the session is still due: the
  // earlier refresh covered only the edition it read.
  const later = sources(true);
  await readTrackedEdition(reads, 'later', NOW + 1, later.sources);
  assert.deepEqual(later.calls, ['server']);
  // Within the day a stamped edition answers from the cache.
  const again = sources(true);
  await readTrackedEdition(reads, 'old', NOW + 2, again.sources);
  assert.deepEqual(again.calls, ['cache']);
});

test('an offline fallback, a refusal and an unreachable server leave the edition due', async () => {
  for (const server of ['offline', 'denied', 'unreachable'] as const) {
    const reads = new EditionServerReads(null);
    await readTrackedEdition(reads, 'e', NOW, sources(true, server).sources);
    assert.equal(reads.due('e', NOW + 1), true, server);
    assert.equal(reads.takeChanges(NOW + 1), null, server);
  }
});

test('a refused edition is never served from a copy cached before the refusal', async () => {
  // Read (and stamped) while its work was visible...
  const reads = new EditionServerReads(null);
  await readTrackedEdition(reads, 'hidden', NOW, sources(true).sources);
  // ...refused once the stamp expired...
  const refused = sources(true, 'denied');
  assert.deepEqual(await readTrackedEdition(reads, 'hidden', NOW + DAY, refused.sources), { kind: 'denied' });
  assert.deepEqual(refused.calls, ['server']);
  // ...and on the next open the server is asked again, not the cache.
  const next = sources(true, 'denied');
  assert.deepEqual(await readTrackedEdition(reads, 'hidden', NOW + DAY + 1, next.sources), { kind: 'denied' });
  assert.deepEqual(next.calls, ['server']);
});

test('stamps are stored only when one changed, without the expired ones', async () => {
  const reads = new EditionServerReads(JSON.stringify({ stale: NOW - DAY - 1, kept: NOW - 1000 }));
  assert.equal(reads.takeChanges(NOW), null);
  await readTrackedEdition(reads, 'new', NOW, sources(false).sources);
  assert.deepEqual(JSON.parse(reads.takeChanges(NOW) ?? 'null'), { kept: NOW - 1000, new: NOW });
  assert.equal(reads.takeChanges(NOW), null);
  // What was stored reads back the same.
  const reloaded = new EditionServerReads(JSON.stringify({ kept: NOW - 1000, new: NOW }));
  assert.equal(reloaded.due('new', NOW + 1), false);
});
