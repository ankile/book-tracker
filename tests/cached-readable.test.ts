import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedReadable } from '../src/lib/stores/cached-readable.ts';

test('cachedReadable retains data while restarting its source listener', () => {
  let starts = 0;
  let stops = 0;
  let update!: (value: string[] | undefined) => void;
  const store = cachedReadable<string[] | undefined>(undefined, (set) => {
    starts += 1;
    update = set;
    return () => {
      stops += 1;
    };
  });

  const firstValues: (string[] | undefined)[] = [];
  const unsubscribeFirst = store.subscribe((value) => firstValues.push(value));
  update(['book']);
  unsubscribeFirst();

  const secondValues: (string[] | undefined)[] = [];
  const unsubscribeSecond = store.subscribe((value) => secondValues.push(value));

  assert.deepEqual(firstValues, [undefined, ['book']]);
  assert.deepEqual(secondValues, [['book']]);
  assert.equal(starts, 2);
  assert.equal(stops, 1);

  unsubscribeSecond();
  assert.equal(stops, 2);
});

test('cachedReadable shares one source listener between subscribers', () => {
  let starts = 0;
  let stops = 0;
  const store = cachedReadable<string[]>([], () => {
    starts += 1;
    return () => {
      stops += 1;
    };
  });

  const unsubscribeFirst = store.subscribe(() => {});
  const unsubscribeSecond = store.subscribe(() => {});
  assert.equal(starts, 1);

  unsubscribeFirst();
  assert.equal(stops, 0);

  unsubscribeSecond();
  assert.equal(stops, 1);
});

test('cachedReadable with graceMs keeps a healthy listener warm across quick remounts and stops after expiry', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  let stops = 0;
  let healthy = true;
  const lifecycle: ('start' | 'warm-hit' | 'stop')[] = [];
  const store = cachedReadable<string[]>([], () => {
    starts += 1;
    return () => {
      stops += 1;
    };
  }, {
    graceMs: 1000,
    shouldKeepWarm: () => healthy,
    onLifecycle: (event) => lifecycle.push(event),
  });

  const unsub1 = store.subscribe(() => {});
  assert.equal(starts, 1);
  unsub1();
  assert.equal(stops, 0, 'held warm during grace window');

  // Re-subscribing inside grace window reuses the live listener.
  t.mock.timers.tick(500);
  const unsub2 = store.subscribe(() => {});
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  unsub2();

  // After full grace window expires, the listener stops cleanly.
  t.mock.timers.tick(999);
  assert.equal(stops, 0);
  t.mock.timers.tick(1);
  assert.equal(stops, 1);

  // When unhealthy, unsubscribing tears down immediately without holding warm.
  const unsub3 = store.subscribe(() => {});
  assert.equal(starts, 2);
  healthy = false;
  unsub3();
  assert.equal(stops, 2, 'failed listener stops immediately on unsubscribe');
  assert.deepEqual(lifecycle, ['start', 'warm-hit', 'stop', 'start', 'stop']);
});
