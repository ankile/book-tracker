// "The published profile may be behind this device's library."
//
// The public profile is a copy of the reader's statistics, and only the
// reader's own app can write it. A write that changes those statistics (a
// reading session, a book) leaves this mark first; the publisher
// (profilePublisher.ts) republishes and takes the mark away. The mark is in
// localStorage, so a page closed before the publisher finished publishes at
// the next launch instead.
//
// Firestore-free: db.ts leaves the marks and cannot be imported by the
// module that reads them without a cycle.

const PREFIX = 'profileStale:';

type MarkStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

// A fresh value each time, so a publisher can tell a mark left during its
// run from the one it started with.
export function markProfileStale(uid: string, storage: MarkStorage = localStorage): void {
  storage.setItem(PREFIX + uid, crypto.randomUUID());
}

export function profileStaleMark(uid: string, storage: MarkStorage = localStorage): string | null {
  return storage.getItem(PREFIX + uid);
}

// Takes away the mark a publish covered, and no newer one.
export function clearProfileStale(uid: string, covered: string, storage: MarkStorage = localStorage): void {
  if (storage.getItem(PREFIX + uid) === covered) storage.removeItem(PREFIX + uid);
}

// Sign-out: the marks are account-scoped and must not outlive the session.
export function forgetProfileStaleMarks(storage: Pick<Storage, 'key' | 'length' | 'removeItem'> = localStorage): void {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null && key.startsWith(PREFIX)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

type Listener = (uid: string) => void;
const landedListeners = new Set<Listener>();

// The server acknowledged a write that left a mark: the publisher can read
// it back now.
export function profileChangeLanded(uid: string): void {
  for (const listener of landedListeners) listener(uid);
}

export function onProfileChangeLanded(listener: Listener): () => void {
  landedListeners.add(listener);
  return () => landedListeners.delete(listener);
}

// /me keeps the profile in step itself while it is open, from the same
// statistics it draws. The publisher stands back meanwhile, or the two
// would write the same document twice.
let holds = 0;
const releaseListeners = new Set<() => void>();

export function holdProfilePublishing(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0) for (const listener of releaseListeners) listener();
  };
}

export function profilePublishingHeld(): boolean {
  return holds > 0;
}

export function onProfilePublishingReleased(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}
