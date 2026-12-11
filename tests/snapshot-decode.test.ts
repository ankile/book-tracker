import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotDecoder } from '../src/lib/firebase/snapshotDecode.ts';

// A QuerySnapshot stand-in: docs in query order plus the changes since the
// previous snapshot of the same listener.
interface FakeDoc { ref: { path: string }; value: string }
type Change = { type: 'added' | 'modified' | 'removed'; doc: FakeDoc };
const fakeDoc = (path: string, value: string): FakeDoc => ({ ref: { path }, value });
const snapshot = (docs: FakeDoc[], changes: Change[]) => ({ docs, docChanges: () => changes });

function counting() {
  const decoded: string[] = [];
  const decode = snapshotDecoder((d: FakeDoc) => {
    decoded.push(d.ref.path);
    return { path: d.ref.path, value: d.value };
  });
  return { decode, decoded };
}

test('a snapshot that changes no document keeps the previous list', () => {
  const { decode, decoded } = counting();
  const a = fakeDoc('u/1/books/a', 'A');
  const b = fakeDoc('u/1/books/b', 'B');
  const first = decode(snapshot([a, b], [{ type: 'added', doc: a }, { type: 'added', doc: b }]));
  assert.deepEqual(first?.map((value) => value.value), ['A', 'B']);
  // The cache→server confirmation or a write acknowledgement.
  assert.equal(decode(snapshot([a, b], [])), null);
  assert.deepEqual(decoded, ['u/1/books/a', 'u/1/books/b']);
});

test('an empty first snapshot is delivered as an empty list, not as unchanged', () => {
  const { decode } = counting();
  assert.deepEqual(decode(snapshot([], [])), []);
  assert.equal(decode(snapshot([], [])), null);
});

test('only changed documents are decoded; unchanged ones keep their objects', () => {
  const { decode, decoded } = counting();
  const a = fakeDoc('u/1/books/a/updates/x', 'A');
  const b = fakeDoc('u/1/books/b/updates/x', 'B');
  const c = fakeDoc('u/1/books/c/updates/x', 'C');
  const first = decode(snapshot([a, b, c], [a, b, c].map((doc) => ({ type: 'added' as const, doc }))));
  assert.ok(first);
  decoded.length = 0;

  const b2 = fakeDoc('u/1/books/b/updates/x', 'B2');
  const d = fakeDoc('u/1/books/d/updates/x', 'D');
  // b modified, c removed, d added — in a new order.
  const second = decode(snapshot([d, b2, a], [
    { type: 'modified', doc: b2 },
    { type: 'removed', doc: c },
    { type: 'added', doc: d },
  ]));
  assert.ok(second);
  assert.deepEqual(decoded.toSorted(), ['u/1/books/b/updates/x', 'u/1/books/d/updates/x']);
  assert.deepEqual(second.map((value) => value.value), ['D', 'B2', 'A']);
  assert.equal(second[2], first[0], 'the unchanged document keeps its decoded object');
  assert.notEqual(second[1], first[1]);

  // A removed document that comes back is decoded afresh.
  decoded.length = 0;
  const c2 = fakeDoc('u/1/books/c/updates/x', 'C2');
  const third = decode(snapshot([d, b2, a, c2], [{ type: 'added', doc: c2 }]));
  assert.deepEqual(third?.map((value) => value.value), ['D', 'B2', 'A', 'C2']);
  assert.deepEqual(decoded, ['u/1/books/c/updates/x']);
});
