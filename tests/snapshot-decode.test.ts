import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeThenRecord, snapshotDecoder } from '../src/lib/firebase/snapshotDecode.ts';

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

test('a document whose decode failed is never served from its value before the change', () => {
  const decode = snapshotDecoder((d: FakeDoc) => {
    if (d.value === 'corrupt') throw new Error(`corrupt ${d.ref.path}`);
    return { path: d.ref.path, value: d.value };
  });
  const a = fakeDoc('u/1/books/a', 'A');
  const b = fakeDoc('u/1/books/b', 'B');
  assert.deepEqual(decode(snapshot([a, b], [{ type: 'added', doc: a }, { type: 'added', doc: b }]))
    ?.map((value) => value.value), ['A', 'B']);

  const corruptB = fakeDoc('u/1/books/b', 'corrupt');
  assert.throws(() => decode(snapshot([a, corruptB], [{ type: 'modified', doc: corruptB }])), /corrupt u\/1\/books\/b/);

  // An unrelated change must not deliver the list with B's old value: the
  // corrupt document is decoded again and fails again.
  const c = fakeDoc('u/1/books/c', 'C');
  assert.throws(() => decode(snapshot([a, corruptB, c], [{ type: 'added', doc: c }])), /corrupt u\/1\/books\/b/);

  // Once B is fixed it decodes afresh.
  const fixedB = fakeDoc('u/1/books/b', 'B2');
  assert.deepEqual(decode(snapshot([a, fixedB, c], [{ type: 'modified', doc: fixedB }]))
    ?.map((value) => value.value), ['A', 'B2', 'C']);
});

test('a snapshot that changes no document after a failed decode decodes again instead of reporting unchanged', () => {
  const decode = snapshotDecoder((d: FakeDoc) => {
    if (d.value === 'corrupt') throw new Error(`corrupt ${d.ref.path}`);
    return { path: d.ref.path, value: d.value };
  });
  const a = fakeDoc('u/1/books/a', 'A');
  assert.ok(decode(snapshot([a], [{ type: 'added', doc: a }])));
  const corruptA = fakeDoc('u/1/books/a', 'corrupt');
  assert.throws(() => decode(snapshot([corruptA], [{ type: 'modified', doc: corruptA }])), /corrupt/);
  // The cache→server confirmation of the corrupt document: "unchanged"
  // would let the listener record a confirmed state over the old list.
  assert.throws(() => decode(snapshot([corruptA], [])), /corrupt/);
});

test('decodeThenRecord records success after the decode and a withdrawal when it throws', () => {
  const recorded: boolean[] = [];
  assert.equal(decodeThenRecord(() => {
    assert.deepEqual(recorded, [], 'nothing is recorded before the decode finishes');
    return 'list';
  }, (succeeded) => recorded.push(succeeded)), 'list');
  assert.deepEqual(recorded, [true]);
  assert.throws(() => decodeThenRecord(() => { throw new Error('bad doc'); }, (succeeded) => recorded.push(succeeded)), /bad doc/);
  assert.deepEqual(recorded, [true, false]);
});
