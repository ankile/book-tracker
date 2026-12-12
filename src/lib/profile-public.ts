import { decodeProfileView } from './firebase/profileDecoders.ts';
import { assertProfileViewFor } from './utils/profileRead.ts';
import type { ProfileView } from './interfaces/profile.ts';

// Public profile projection from the publicweb function. Kept apart from
// firebase/db.ts so the anonymous /profiles/<username> page loads neither
// Firestore nor Auth: only the owner fallback (a private profile, or a
// projection error) imports them. Under `vite dev` nothing serves
// /profiles/*.json — the path falls through to the SPA shell — so other
// people's profiles only resolve against a deployed or emulated stack; the
// content-type check turns that into a clear error instead of a JSON parse
// failure.
// The renderer inlines the profile as <script id="profile-bootstrap"> on a
// fresh /profiles/<username> load, so the SPA hydrates synchronously instead
// of fetching /profiles/<username>.json and flashing "Loading…". Consumed
// once: the element is removed on read, so a client-side navigation to
// another profile — or a return visit — falls through to the fetch and gets
// fresh data. A malformed or mismatched block is ignored, not surfaced, so a
// broken inline can only cost the fetch it would have replaced.
function readInlineProfile(username: string): ProfileView | undefined {
  if (typeof document === 'undefined') return undefined;
  const element = document.getElementById('profile-bootstrap');
  if (element === null) return undefined;
  const text = element.textContent ?? '';
  element.remove();
  if (text.trim() === '') return undefined;
  try {
    const payload: unknown = JSON.parse(text);
    return assertProfileViewFor(decodeProfileView(payload, `profiles/${username} (inline)`), username);
  } catch {
    return undefined;
  }
}

export async function fetchPublicProfile(username: string): Promise<ProfileView | null> {
  // credentials: 'omit' — the CDN varies on cookie, so a first-party cookie
  // would turn the shared cache entry into one per viewer (SEC-092).
  const response = await fetch(`/profiles/${encodeURIComponent(username)}.json`, { credentials: 'omit' });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Public profile request failed with status ${response.status}.`);
  }
  const contentType = response.headers.get('Content-Type') ?? '';
  if (!contentType.startsWith('application/json')) {
    throw new Error(
      `Public profile request returned ${contentType || 'no content type'}; `
      + '/profiles/<username>.json is served by the publicweb function, not by vite dev.',
    );
  }
  const payload: unknown = await response.json();
  // Not db.ts's decodeStored: that wrapper reports *this* user's own data as
  // broken (error banner + a firestore.decode_failed row written under the
  // viewer's uid). A stranger's malformed public profile must fail only
  // the page it belongs to — the throw is handled by the profile route.
  return assertProfileViewFor(decodeProfileView(payload, `profiles/${username}.json`), username);
}

// The public projection alone (no auth). Returns null for a missing or
// private profile; the caller falls back to the owner read. A fresh page
// load carries the profile inline, so it hydrates with no fetch (and no
// loading flash); a client-side navigation fetches.
export function getPublicProfile(username: string): Promise<ProfileView | null> {
  const inline = readInlineProfile(username);
  if (inline !== undefined) return Promise.resolve(inline);
  return fetchPublicProfile(username);
}
