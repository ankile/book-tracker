// Stands in for the Firebase-facing modules of the client timer path
// (functions.ts, auth.ts, db.ts, timerOutbox.ts and firebase/firestore), so
// the real timerStart, timerWarmup, timeTracking and timer-recovery modules
// run in node against observable callables and server documents.
import { writable } from 'svelte/store';
import type { Writable } from 'svelte/store';

export type Call = { name: string; data: unknown };
export const state = {
  calls: [] as Call[],
  handlers: new Map<string, (data: unknown) => unknown>(),
  // Server documents by path, read by getDocFromServer.
  docs: new Map<string, Record<string, unknown>>(),
  outbox: new Map<string, unknown>(),
  batches: [] as unknown[][],
};
export function reset(): void {
  state.calls.length = 0;
  state.handlers.clear();
  state.docs.clear();
  state.outbox.clear();
  state.batches.length = 0;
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
export async function getDocFromServer(ref: { path: string }) {
  const data = state.docs.get(ref.path);
  return {
    exists: () => data !== undefined,
    get: (field: string) => data?.[field],
    data: () => data,
  };
}
export function writeBatch() {
  const ops: unknown[] = [];
  return {
    update: (ref: { path: string }, data: unknown) => ops.push(['update', ref.path, data]),
    set: (ref: { path: string }, data: unknown) => ops.push(['set', ref.path, data]),
    commit: async () => {
      state.batches.push(ops);
    },
  };
}
export async function waitForPendingWrites(): Promise<void> {}
export function onSnapshot(): never {
  throw new Error('Unexpected listener.');
}
