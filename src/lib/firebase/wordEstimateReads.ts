// Read policy for Word Counter estimates on catalog editions. An estimate
// changes only when someone sends one from Word Counter, yet every app open
// needs one edition per linked book (a few hundred). So the local cache
// answers first and the server only on a miss, and at most once per
// WORD_ESTIMATE_REFRESH_MS one app open re-reads every edition it needs
// from the server: a new estimate shows up within that bound, or at once
// for an edition this device has never read.
export const WORD_ESTIMATE_REFRESH_MS = 24 * 60 * 60 * 1000;
export const WORD_ESTIMATE_REFRESH_KEY = 'wordEstimatesRefreshedAt';

// Due when no refresh is recorded, the stored stamp is unreadable or in the
// future (a wrong clock must not postpone refreshes indefinitely), or it is
// a full period old.
export function wordEstimateRefreshDue(stored: string | null, now: number): boolean {
  if (stored === null) return true;
  const last = Number(stored);
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= WORD_ESTIMATE_REFRESH_MS;
}

export interface EditionRead<S> {
  snapshot: S;
  // Whether the server answered; only then does the read count towards a
  // completed refresh.
  fromServer: boolean;
}

export interface EditionSources<S> {
  // Rejects when the document is not in the local cache.
  cache: () => Promise<S>;
  // A server read: an online getDoc. Offline it may answer from the cache.
  server: () => Promise<S>;
  servedFromCache: (snapshot: S) => boolean;
  missingFromCache: (error: unknown) => boolean;
}

export async function readEdition<S>(refresh: boolean, sources: EditionSources<S>): Promise<EditionRead<S>> {
  if (!refresh) {
    try {
      return { snapshot: await sources.cache(), fromServer: false };
    } catch (error) {
      if (!sources.missingFromCache(error)) throw error;
    }
  }
  const snapshot = await sources.server();
  return { snapshot, fromServer: !sources.servedFromCache(snapshot) };
}
