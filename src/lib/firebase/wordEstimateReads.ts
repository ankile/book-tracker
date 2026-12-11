// Read policy for Word Counter estimates on catalog editions. An estimate
// changes only when someone sends one from Word Counter, yet every app open
// needs one edition per linked book (a few hundred). So the local cache
// answers first and the server only on a miss, and each edition is re-read
// from the server at most once per WORD_ESTIMATE_REFRESH_MS: a new estimate
// shows up within that bound, or at once for an edition this device has
// never read. The bound is per edition, so an edition first asked for late
// in a session, or one an offline read could not refresh, gets its own
// server read instead of waiting for some other edition's refresh to expire.
export const WORD_ESTIMATE_REFRESH_MS = 24 * 60 * 60 * 1000;
// Editions are public catalog records, so the stamps need no account scope.
export const WORD_ESTIMATE_SERVER_READS_KEY = 'wordEstimateServerReads';
// The single device-wide stamp this replaced; removed on first use.
export const LEGACY_WORD_ESTIMATE_REFRESH_KEY = 'wordEstimatesRefreshedAt';

// When this device last read each edition from the server. Absent, expired
// and future stamps (a wrong clock must not postpone refreshes) all mean
// due. Only a read the server answered is stamped.
export class EditionServerReads {
  readonly #at: Map<string, number>;
  #changed = false;

  constructor(stored: string | null) {
    this.#at = new Map();
    if (stored === null) return;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${WORD_ESTIMATE_SERVER_READS_KEY} is not an object: ${stored}`);
    }
    for (const [editionId, at] of Object.entries(parsed)) {
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        throw new Error(`${WORD_ESTIMATE_SERVER_READS_KEY} has a bad stamp for ${editionId}: ${String(at)}`);
      }
      this.#at.set(editionId, at);
    }
  }

  due(editionId: string, now: number): boolean {
    const last = this.#at.get(editionId);
    return last === undefined || last > now || now - last >= WORD_ESTIMATE_REFRESH_MS;
  }

  stamp(editionId: string, at: number): void {
    this.#at.set(editionId, at);
    this.#changed = true;
  }

  // The JSON to store when a stamp changed since the last call, else null.
  // Stamps that are no longer current are dropped: they mean the same as
  // none, and the map would otherwise grow with every edition ever read.
  takeChanges(now: number): string | null {
    if (!this.#changed) return null;
    this.#changed = false;
    const current: Record<string, number> = {};
    for (const [editionId, at] of this.#at) {
      if (!this.due(editionId, now)) current[editionId] = at;
    }
    return JSON.stringify(current);
  }
}

// What one edition read came to. A refusal (the rules refuse an edition
// whose work is hidden or merged) and an unreachable server both mean no
// estimate; they differ in what happens next (see readTrackedEdition).
export type EditionRead<S> =
  | { kind: 'read'; snapshot: S; fromServer: boolean }
  | { kind: 'denied' }
  | { kind: 'unreachable' };

export interface EditionSources<S> {
  // Rejects when the document is not in the local cache.
  cache: () => Promise<S>;
  // A server read: an online getDoc. Offline it may answer from the cache.
  server: () => Promise<S>;
  servedFromCache: (snapshot: S) => boolean;
  missingFromCache: (error: unknown) => boolean;
  denied: (error: unknown) => boolean;
  unreachable: (error: unknown) => boolean;
}

export async function readEdition<S>(refresh: boolean, sources: EditionSources<S>): Promise<EditionRead<S>> {
  if (!refresh) {
    try {
      return { kind: 'read', snapshot: await sources.cache(), fromServer: false };
    } catch (error) {
      if (!sources.missingFromCache(error)) throw error;
    }
  }
  let snapshot: S;
  try {
    snapshot = await sources.server();
  } catch (error) {
    if (sources.denied(error)) return { kind: 'denied' };
    if (sources.unreachable(error)) return { kind: 'unreachable' };
    throw error;
  }
  return { kind: 'read', snapshot, fromServer: !sources.servedFromCache(snapshot) };
}

// One edition read under the per-edition refresh: from the server when its
// stamp is due, stamped only when the server answered. A refused edition is
// never stamped, so it stays due and the copy the local cache may still hold
// from before its work was hidden or merged is never served: the server is
// asked again (and refuses again) on each app open instead.
export async function readTrackedEdition<S>(
  reads: EditionServerReads,
  editionId: string,
  now: number,
  sources: EditionSources<S>,
): Promise<EditionRead<S>> {
  const outcome = await readEdition(reads.due(editionId, now), sources);
  if (outcome.kind === 'read' && outcome.fromServer) reads.stamp(editionId, now);
  return outcome;
}
