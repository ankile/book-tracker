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
    const changed = new Set<string>();
    for (const change of changes) {
      const path = change.doc.ref.path;
      if (change.type === 'removed') byPath.delete(path);
      else changed.add(path);
    }
    const values = snapshot.docs.map((snapshotDoc) => {
      const path = snapshotDoc.ref.path;
      if (!changed.has(path) && byPath.has(path)) return byPath.get(path) as T;
      const value = decode(snapshotDoc);
      byPath.set(path, value);
      return value;
    });
    delivered = true;
    return values;
  };
}
