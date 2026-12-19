// Stands in for the Firebase-facing modules of the client timer path
// (functions.ts, auth.ts, db.ts, timerOutbox.ts and firebase/firestore), so
// the real timerStart, timerWarmup, timeTracking and timer-recovery modules
// run in node against observable callables and server documents.
import { writable } from 'svelte/store';
import type { Writable } from 'svelte/store';
import { readAsReleased } from '../released-66e0232/readers.ts';

export type Call = { name: string; data: unknown };
export const state = {
  calls: [] as Call[],
  handlers: new Map<string, (data: unknown) => unknown>(),
  // Server documents by path, read by getDocFromServer.
  docs: new Map<string, Record<string, unknown>>(),
  outbox: new Map<string, unknown>(),
  batches: [] as unknown[][],
  // Paths getDocFromServer was asked for, and reads that answer with a
  // promise of the test's choosing (one that hangs or rejects) instead.
  reads: [] as string[],
  readOverrides: new Map<string, () => Promise<never>>(),
  listeners: [] as string[],
  activeListeners: new Set<string>(),
  allowListeners: false,
};
export function reset(): void {
  state.calls.length = 0;
  state.handlers.clear();
  state.docs.clear();
  state.outbox.clear();
  state.batches.length = 0;
  state.reads.length = 0;
  state.readOverrides.clear();
  state.listeners.length = 0;
  state.activeListeners.clear();
  state.allowListeners = false;
}

// functions.ts
function callable(name: string) {
  return async (data: unknown) => {
    state.calls.push({ name, data });
    const handler = state.handlers.get(name);
    if (handler === undefined) throw new Error(`Unexpected ${name} call.`);
    return { data: await handler(data) };
  };
}
export const timerAccept = callable('accept');
export const timerContext = callable('context');
export const timerAcknowledge = callable('acknowledge');
export const timerSweep = callable('sweep');
export const timerClear = callable('clear');
export const timerReplace = callable('replace');

// auth.ts
export const auth = { currentUser: { uid: 'reader' } as { uid: string } | null };

// db.ts
export const db = {};
export const userStore: Writable<unknown> = writable(undefined);
export const booksStore: Writable<unknown> = writable(undefined);
export const Database = {
  getUser: () => userStore,
  getAllBooks: () => booksStore,
};

// timerOutbox.ts
export async function putOutbox(row: { id: string }): Promise<void> {
  state.outbox.set(row.id, row);
}
export async function listOutbox(): Promise<unknown[]> {
  return [...state.outbox.values()];
}
export async function removeOutbox(_uid: string, id: string): Promise<void> {
  state.outbox.delete(id);
}
export function withTimerLock<T>(_uid: string, work: () => Promise<T>): Promise<T> {
  return work();
}

// firebase/firestore
export function doc(_db: unknown, ...segments: string[]): { path: string } {
  return { path: segments.join('/') };
}
function snapshot(data: Record<string, unknown> | undefined) {
  return {
    exists: () => data !== undefined,
    get: (field: string) => data?.[field],
    data: () => data,
  };
}
export async function getDocFromServer(ref: { path: string }) {
  state.reads.push(ref.path);
  const override = state.readOverrides.get(ref.path);
  if (override) return override();
  return snapshot(state.docs.get(ref.path));
}
type Filter = { field: string; op: '==' | '>='; value: unknown };
export function collection(_db: unknown, ...segments: string[]): { path: string } {
  return { path: segments.join('/') };
}
export function where(field: string, op: '==' | '>=', value: unknown): Filter {
  return { field, op, value };
}
export function limit(count: number): { limit: number } {
  return { limit: count };
}
export function query(ref: { path: string }, ...constraints: (Filter | { limit: number })[]) {
  return { path: ref.path, filters: constraints.filter((c): c is Filter => 'field' in c) };
}
// Equality and lower-bound filters over the documents directly inside the
// collection.
export async function getDocsFromServer(q: { path: string; filters: Filter[] }) {
  const docs = [...state.docs.entries()]
    .filter(([path, data]) =>
      path.startsWith(`${q.path}/`) && !path.slice(q.path.length + 1).includes('/') &&
      q.filters.every((filter) => filter.op === '=='
        ? data[filter.field] === filter.value
        : (data[filter.field] as number) >= (filter.value as number)))
    .map(([, data]) => snapshot(data));
  return { docs };
}
export function writeBatch() {
  const ops: unknown[] = [];
  return {
    update: (ref: { path: string }, data: unknown) => ops.push(['update', ref.path, data]),
    set: (ref: { path: string }, data: unknown) => ops.push(['set', ref.path, data]),
    commit: async () => {
      // Every document this client writes must still read on a device
      // running the released bundle.
      for (const [, path, data] of ops as [string, string, Record<string, unknown>][])
        readAsReleased(path, data);
      state.batches.push(ops);
    },
  };
}
export async function waitForPendingWrites(): Promise<void> {}
export function onSnapshot(
  ref: { path: string },
  onNext: (snap: { exists: () => boolean; get: (field: string) => unknown; data: () => Record<string, unknown> | undefined }) => void,
): () => void {
  if (!state.allowListeners) throw new Error('Unexpected listener.');
  state.listeners.push(ref.path);
  state.activeListeners.add(ref.path);
  let active = true;
  const data = state.docs.get(ref.path);
  queueMicrotask(() => {
    if (!active) return;
    onNext({
      exists: () => data !== undefined,
      get: (field: string) => data?.[field],
      data: () => data,
    });
  });
  return () => {
    active = false;
    state.activeListeners.delete(ref.path);
  };
}
