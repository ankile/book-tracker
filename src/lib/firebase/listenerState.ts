// Companion to a listener's data store: the metadata of its latest
// snapshot, so the planner can say whether the sessions it averaged are
// cache-only or still have local writes waiting (docs/to-read-plan.md), and
// /me publishes its profile only from server-confirmed inputs.
//
//   undefined  loading: the listener has not delivered yet, or it stopped.
//              The data it retains is no longer confirmed by anything, so a
//              remount waits for the restarted listener before treating
//              that data as current.
//   'failed'   the latest snapshot could not be decoded, or the listener
//              died with an error. Not confirmed either, and not loading:
//              nothing will arrive until the data is fixed or the page is
//              reloaded, so a page must say so instead of waiting.
//   metadata   the latest snapshot decoded; its fromCache/hasPendingWrites.
//
// Firestore-free so tests can drive it; db.ts holds one per listener kind.
import { get, writable, type Readable, type Writable } from 'svelte/store';
import { decodeThenRecord } from './snapshotDecode.ts';

export interface SnapshotState {
  fromCache: boolean;
  hasPendingWrites: boolean;
}

export const LISTENER_FAILED = 'failed';
export type ListenerState = SnapshotState | typeof LISTENER_FAILED | undefined;

export class ListenerStates {
  readonly #stores = new Map<string, Writable<ListenerState>>();

  #store(key: string): Writable<ListenerState> {
    let store = this.#stores.get(key);
    if (store === undefined) {
      store = writable<ListenerState>(undefined);
      this.#stores.set(key, store);
    }
    return store;
  }

  read(key: string): Readable<ListenerState> {
    return { subscribe: this.#store(key).subscribe };
  }

  // Runs a snapshot's decode, then records the snapshot's own state once it
  // decodes and 'failed' when it throws. The error still propagates. A
  // listener's state must never vouch for a snapshot that could not
  // replace the data it left behind: /me's publish gate would publish
  // stats from that data.
  recordDecode<T>(key: string, metadata: SnapshotState, decode: () => T): T {
    return decodeThenRecord(decode, (succeeded) => this.#set(key, succeeded ? metadata : LISTENER_FAILED));
  }

  // The listener died: its data is frozen and nothing will replace it.
  fail(key: string): void {
    this.#set(key, LISTENER_FAILED);
  }

  // The listener stopped: back to loading until a restarted one delivers.
  stop(key: string): void {
    this.#set(key, undefined);
  }

  // Writes only a real change: every subscriber reruns on a set. A
  // writable already skips an equal primitive; the metadata is a fresh
  // object each time, so it is compared field by field.
  #set(key: string, state: ListenerState): void {
    const store = this.#store(key);
    if (state === undefined || state === LISTENER_FAILED) {
      store.set(state);
      return;
    }
    const previous = get(store);
    if (
      typeof previous === 'object'
      && previous.fromCache === state.fromCache
      && previous.hasPendingWrites === state.hasPendingWrites
    ) return;
    store.set({ fromCache: state.fromCache, hasPendingWrites: state.hasPendingWrites });
  }
}
