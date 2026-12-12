// Incremental decoding for query listeners. A snapshot that changes no
// document (the cache→server confirmation, a pending write's
// acknowledgement, going offline) must not rebuild every decoded object:
// /me reruns every analytic over ~3.5k sessions on a new array, and every
// BookList row re-renders on new book objects. Only added or modified
// documents are decoded; the rest keep their previous object, so the
// identity of an unchanged record is stable across snapshots.
//
// Structural types so tests can drive it without Firestore; a
// QuerySnapshot satisfies them.
export interface SnapshotDocLike {
  readonly ref: { readonly path: string };
}

export interface SnapshotLike<D extends SnapshotDocLike> {
  readonly docs: readonly D[];
  docChanges(): readonly { readonly type: 'added' | 'modified' | 'removed'; readonly doc: D }[];
}

// One decoder per listener: its first snapshot reports every document as
// added. Returns the decoded list in snapshot order, or null when the
// snapshot changed no document and the previous list still stands.
export function snapshotDecoder<D extends SnapshotDocLike, T>(
  decode: (doc: D) => T,
): (snapshot: SnapshotLike<D>) => T[] | null {
  const byPath = new Map<string, T>();
  let delivered = false;
  return (snapshot) => {
    // docChanges() without includeMetadataChanges leaves out documents
    // whose only change is their pending-write flag.
    const changes = snapshot.docChanges();
    if (delivered && changes.length === 0) return null;
    // Every changed document drops its previous object before anything is
    // decoded: if a decode throws, that document must not be served from
    // its pre-change value by a later snapshot that changes something else.
    // It stays absent, so every later snapshot decodes it again and throws
    // again until the document is fixed.
    for (const change of changes) byPath.delete(change.doc.ref.path);
    // Until this snapshot decodes, nothing stands: a snapshot that changes
    // no document after a failed one decodes the failed document again
    // instead of reporting the failed list as unchanged.
    delivered = false;
    const values = snapshot.docs.map((snapshotDoc) => {
      const path = snapshotDoc.ref.path;
      if (byPath.has(path)) return byPath.get(path) as T;
      const value = decode(snapshotDoc);
      byPath.set(path, value);
      return value;
    });
    delivered = true;
    return values;
  };
}

// Runs a snapshot's decode and then records its state: the snapshot's own
// state (succeeded = true) once it decodes, a withdrawn one (false) when
// the decode throws. The error still propagates. A listener's state must
// never vouch for a snapshot that could not replace the data it left
// behind: /me's publish gate would publish stats from that data.
export function decodeThenRecord<T>(decode: () => T, record: (succeeded: boolean) => void): T {
  let succeeded = false;
  try {
    const value = decode();
    succeeded = true;
    return value;
  } finally {
    record(succeeded);
  }
}

// For a listener whose snapshot decodes as one value (the own-profile
// query): returns { value } when the snapshot is decoded, or null when it
// changed no document and the previous value still stands. A snapshot that
// changes no document after a failed decode decodes again instead of
// reporting the failed value as unchanged: until a decode succeeds,
// nothing stands.
export function wholeSnapshotDecoder<S extends { docChanges(): readonly unknown[] }, T>(
  decode: (snapshot: S) => T,
): (snapshot: S) => { value: T } | null {
  let delivered = false;
  return (snapshot) => {
    if (delivered && snapshot.docChanges().length === 0) return null;
    delivered = false;
    const value = decode(snapshot);
    delivered = true;
    return { value };
  };
}
