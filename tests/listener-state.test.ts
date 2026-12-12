import assert from 'node:assert/strict';
import test from 'node:test';
import { get } from 'svelte/store';
import { ListenerStates, type ListenerState } from '../src/lib/firebase/listenerState.ts';
import { historyNote, planPageLoading } from '../src/lib/utils/planView.ts';
import { profileInputsConfirmed } from '../src/lib/utils/stats.ts';

const server = { fromCache: false, hasPendingWrites: false };
const cached = { fromCache: true, hasPendingWrites: false };

function watched(states: ListenerStates, key: string) {
  const seen: ListenerState[] = [];
  const unsubscribe = states.read(key).subscribe((state) => seen.push(state));
  return { seen, unsubscribe };
}

test('a listener state is loading until a snapshot decodes, then that snapshot\'s metadata', () => {
  const states = new ListenerStates();
  assert.equal(get(states.read('u1')), undefined);
  assert.equal(states.recordDecode('u1', cached, () => 'books'), 'books');
  assert.deepEqual(get(states.read('u1')), cached);
  states.recordDecode('u1', server, () => 'books');
  assert.deepEqual(get(states.read('u1')), server);
  // Keys are independent.
  assert.equal(get(states.read('u2')), undefined);
});

test('a decode failure reads as failed, not as loading, until a later snapshot decodes', () => {
  const states = new ListenerStates();
  states.recordDecode('u1', server, () => 'books');
  assert.throws(() => states.recordDecode('u1', server, () => { throw new Error('bad book'); }), /bad book/);
  assert.equal(get(states.read('u1')), 'failed');
  // A failed first snapshot too: nothing will arrive, so it is not loading.
  const fresh = new ListenerStates();
  assert.throws(() => fresh.recordDecode('u1', cached, () => { throw new Error('bad'); }));
  assert.equal(get(fresh.read('u1')), 'failed');
  // A later snapshot that decodes clears the failure.
  states.recordDecode('u1', cached, () => 'fixed');
  assert.deepEqual(get(states.read('u1')), cached);
});

test('a listener error reads as failed; stopping resets to loading', () => {
  const states = new ListenerStates();
  states.recordDecode('u1', server, () => 'sessions');
  states.fail('u1');
  assert.equal(get(states.read('u1')), 'failed');
  states.stop('u1');
  assert.equal(get(states.read('u1')), undefined);
  states.recordDecode('u1', server, () => 'sessions');
  states.stop('u1');
  assert.equal(get(states.read('u1')), undefined);
});

test('a listener state notifies subscribers only on a real change', () => {
  const states = new ListenerStates();
  const { seen, unsubscribe } = watched(states, 'u1');
  states.recordDecode('u1', { ...server }, () => 1);
  states.recordDecode('u1', { ...server }, () => 2);
  states.fail('u1');
  states.fail('u1');
  states.stop('u1');
  states.stop('u1');
  unsubscribe();
  assert.deepEqual(seen, [undefined, server, 'failed', undefined]);
});

test('/me\'s gate treats a failed input as not confirmed', () => {
  assert.equal(profileInputsConfirmed([server, server, server, server]), true);
  assert.equal(profileInputsConfirmed([server, 'failed', server, server]), false);
  assert.equal(profileInputsConfirmed(['failed']), false);
});

test('/to-read says the history failed instead of loading for good', () => {
  assert.match(historyNote(undefined) ?? '', /^Loading reading history/);
  const failed = historyNote('failed') ?? '';
  assert.doesNotMatch(failed, /Loading/);
  assert.match(failed, /could not be loaded/);
  assert.equal(historyNote(server), null);
  assert.match(historyNote(cached) ?? '', /cache/);
  assert.match(historyNote({ fromCache: false, hasPendingWrites: true }) ?? '', /waiting for the server/);

  const loaded = { booksLoaded: true, planLoaded: true };
  // Sessions still on their way: loading.
  assert.equal(planPageLoading({ ...loaded, sessionsLoaded: false, historyState: undefined }), true);
  // The sessions listener failed before delivering: render, with the note.
  assert.equal(planPageLoading({ ...loaded, sessionsLoaded: false, historyState: 'failed' }), false);
  assert.equal(planPageLoading({ ...loaded, sessionsLoaded: true, historyState: server }), false);
  // A failed history does not skip the books or the plan.
  assert.equal(planPageLoading({ booksLoaded: false, planLoaded: true, sessionsLoaded: true, historyState: 'failed' }), true);
  assert.equal(planPageLoading({ booksLoaded: true, planLoaded: false, sessionsLoaded: true, historyState: 'failed' }), true);
});
