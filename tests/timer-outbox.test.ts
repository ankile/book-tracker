import assert from 'node:assert/strict';
import test from 'node:test';
import type { OutboxRecord } from '../src/lib/firebase/timerOutbox.ts';

// A small IndexedDB stand-in: one persistent store shared by every
// connection, connections the test can close the way browsers do, and opens
// the test can fail.
type Key = [string, string];
const rows = new Map<string, unknown>();
const keyOf = (key: Key) => JSON.stringify(key);
class FakeRequest<T> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  succeed(value: T) {
    queueMicrotask(() => {
      this.result = value;
      this.onsuccess?.();
    });
    return this;
  }
  fail(error: DOMException) {
    queueMicrotask(() => {
      this.error = error;
      this.onerror?.();
    });
    return this;
  }
}
const lost = () => new DOMException('Connection to Indexed Database server lost.', 'UnknownError');
class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: DOMException | null = null;
  aborted = false;
  // WebKit after a lost server connection: every request and the
  // transaction fail with UnknownError, and nothing is written.
  readonly failure: DOMException | null;
  constructor(failure: DOMException | null = null) {
    this.failure = failure;
    // Completes after the requests queued in this turn and their callbacks.
    setTimeout(() => {
      if (this.failure) {
        this.error = this.failure;
        this.onerror?.();
      } else if (!this.aborted) this.oncomplete?.();
    }, 0);
  }
  abort() {
    this.aborted = true;
    queueMicrotask(() => this.onabort?.());
  }
  objectStore() {
    const failure = this.failure;
    if (failure)
      return {
        get: () => new FakeRequest<unknown>(),
        put: () => new FakeRequest<undefined>(),
        delete: () => new FakeRequest<undefined>(),
        getAll: () => new FakeRequest<unknown[]>().fail(failure),
      };
    return {
      get: (key: Key) => new FakeRequest<unknown>().succeed(rows.get(keyOf(key))),
      put: (value: { uid: string; id: string }) => {
        rows.set(keyOf([value.uid, value.id]), structuredClone(value));
        return new FakeRequest<undefined>().succeed(undefined);
      },
      delete: (key: Key) => {
        rows.delete(keyOf(key));
        return new FakeRequest<undefined>().succeed(undefined);
      },
      getAll: (range: { lower: Key }) =>
        new FakeRequest<unknown[]>().succeed(
          [...rows.values()].filter((row) => (row as { uid: string }).uid === range.lower[0]),
        ),
    };
  }
}
let refused = 0;
let failTransactions = 0;
class FakeDatabase {
  closed = false;
  onclose: (() => void) | null = null;
  onversionchange: (() => void) | null = null;
  transaction() {
    if (this.closed) {
      refused++;
      throw new DOMException('The database connection is closing.', 'InvalidStateError');
    }
    if (failTransactions > 0) {
      failTransactions--;
      return new FakeTransaction(lost());
    }
    return new FakeTransaction();
  }
  close() {
    this.closed = true;
  }
  createObjectStore() {}
}
const connections: FakeDatabase[] = [];
let failOpens = 0;
let throwNextOpen = false;
const indexedDB = {
  open() {
    if (throwNextOpen) {
      throwNextOpen = false;
      throw new DOMException('IndexedDB is not allowed here.', 'SecurityError');
    }
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => {
      if (failOpens > 0) {
        failOpens--;
        request.error = lost();
        request.onerror?.();
        return;
      }
      const connection = new FakeDatabase();
      connections.push(connection);
      request.result = connection;
      if (connections.length === 1) request.onupgradeneeded?.();
      request.onsuccess?.();
    }, 0);
    return request;
  },
};
Object.defineProperty(globalThis, 'indexedDB', { value: indexedDB, configurable: true });
Object.defineProperty(globalThis, 'IDBKeyRange', {
  value: { bound: (lower: Key, upper: Key) => ({ lower, upper }) },
  configurable: true,
});
Object.defineProperty(globalThis, 'window', { value: new EventTarget(), configurable: true });

const { listOutbox, putOutbox } = await import('../src/lib/firebase/timerOutbox.ts');

function record(id: string): OutboxRecord {
  return {
    uid: 'reader',
    id,
    intent: {
      version: 2, action: 'start', operationId: id, timerId: crypto.randomUUID(), bookId: 'book-1',
      connection: { provider: 'none', revision: 'legacy' }, start: '2026-12-10T08:00:00.000Z', end: null,
      description: 'Dune', remote: null,
    },
    timer: null,
    startClock: null,
    method: 'batch',
    expectedRunning: null,
    sourceId: null,
    correctedProjectId: null,
    state: 'pending',
    errorCode: null,
  };
}
const ids = async () => (await listOutbox('reader')).map((row) => row.id).sort();

test('a connection the browser dropped without a close event is reopened once', async () => {
  const first = crypto.randomUUID();
  await putOutbox(record(first));
  assert.equal(connections.length, 1);
  // WebKit after suspension: the connection is dead, and says so only when
  // a transaction is refused.
  connections[0].closed = true;
  const second = crypto.randomUUID();
  await putOutbox(record(second));
  assert.equal(connections.length, 2, 'one fresh connection');
  assert.deepEqual(await ids(), [first, second].sort());
  assert.equal(connections.length, 2, 'the fresh connection is kept');
});

test('a close event forgets the connection', async () => {
  const before = connections.length;
  const refusedBefore = refused;
  const current = connections.at(-1)!;
  current.closed = true;
  current.onclose?.();
  await ids();
  assert.equal(connections.length, before + 1);
  assert.equal(refused, refusedBefore, 'the closed connection is not tried first');
});

test('a version change closes and forgets the connection', async () => {
  const before = connections.length;
  const current = connections.at(-1)!;
  current.onversionchange?.();
  assert.equal(current.closed, true);
  await ids();
  assert.equal(connections.length, before + 1);
});

test('a failed open is retried once, and a second failure is not cached', async () => {
  const forgetCurrent = () => {
    const current = connections.at(-1)!;
    current.closed = true;
    current.onclose?.();
  };
  forgetCurrent();
  failOpens = 1;
  let before = connections.length;
  await ids();
  assert.equal(connections.length, before + 1, 'the retry opened');

  forgetCurrent();
  failOpens = 2;
  await assert.rejects(listOutbox('reader'), /Indexed Database server lost/);
  before = connections.length;
  await ids();
  assert.equal(connections.length, before + 1, 'the next call opens again');
});

test('an open that throws synchronously is not cached', async () => {
  const current = connections.at(-1)!;
  current.closed = true;
  current.onclose?.();
  throwNextOpen = true;
  await assert.rejects(listOutbox('reader'), /not allowed/);
  const before = connections.length;
  await ids();
  assert.equal(connections.length, before + 1, 'the next call opens again');
});

test('a transaction that fails with UnknownError is reopened once', async () => {
  const before = connections.length;
  failTransactions = 1;
  const written = crypto.randomUUID();
  await putOutbox(record(written));
  assert.equal(connections.length, before + 1, 'one fresh connection');
  assert.ok((await ids()).includes(written));

  failTransactions = 1;
  assert.ok((await ids()).includes(written), 'a failed read is retried too');
  assert.equal(connections.length, before + 2);
});

test('other transaction failures are not retried', async () => {
  const before = connections.length;
  const current = connections.at(-1)!;
  const transaction = current.transaction.bind(current);
  current.transaction = () => {
    throw new DOMException('Quota exceeded.', 'QuotaExceededError');
  };
  await assert.rejects(listOutbox('reader'), /Quota exceeded/);
  current.transaction = transaction;
  assert.equal(connections.length, before);
});

// A stop saved on this device keeps the stopped timer's start clock, so a
// replay corrects it as the tap would have. Records saved before it existed
// have no such key.
test('a saved stop keeps its timer\'s start clock; older records decode without one', async () => {
  const id = crypto.randomUUID(), timerId = crypto.randomUUID();
  const stop: OutboxRecord = {
    ...record(id),
    intent: {
      version: 2, action: 'stop', operationId: id, timerId, bookId: 'book-1',
      connection: { provider: 'none', revision: 'legacy' }, start: '2026-12-10T08:00:00.000Z',
      end: '2026-12-10T08:30:00.000Z', description: 'Dune', remote: null,
    },
    timer: {
      version: 2, timerId, operationId: crypto.randomUUID(), connection: { provider: 'none', revision: 'legacy' },
      state: 'local', start: '2026-12-10T08:00:00.000Z', claimedAt: 1, remote: null, queueId: null, errorCode: null,
    },
    startClock: { timerId, startClockOffset: -120_000, installId: crypto.randomUUID() },
  };
  await putOutbox(stop);
  const listed = (await listOutbox('reader')).find((row) => row.id === id);
  assert.deepEqual(listed?.startClock, stop.startClock);
  const older = crypto.randomUUID();
  const { startClock: _dropped, ...saved } = { ...record(older) };
  await putOutbox(saved as OutboxRecord);
  assert.equal((await listOutbox('reader')).find((row) => row.id === older)?.startClock, null);
  const foreign = crypto.randomUUID();
  await assert.rejects(
    putOutbox({ ...stop, id: foreign, intent: { ...stop.intent, operationId: foreign }, startClock: { ...stop.startClock!, timerId: crypto.randomUUID() } }),
    /start clock/,
  );
});
