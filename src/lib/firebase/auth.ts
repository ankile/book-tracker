import { writable } from 'svelte/store';
import type { Readable } from 'svelte/store';
import type { User } from 'firebase/auth';
import {
  browserLocalPersistence,
  connectAuthEmulator,
  getAuth,
  initializeAuth,
  onAuthStateChanged,
  OAuthProvider,
  linkWithCredential,
  signInWithCredential,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut
} from 'firebase/auth';
import { app } from './index.ts';
import { browser } from '$app/environment';
import { clearErrors } from '../stores/errors.ts';
import { refreshVerification, sendVerificationEmail, syncVerifiedClaim } from './emailVerification.ts';
import { markLaunch } from '../launch-timing.ts';
import { hasPersistedUser } from './persistedSession.ts';
import { emulatorPorts } from './emulatorPorts.ts';
import { completeApple } from './apple.ts';
import type { AppleSession, AppleToken } from './apple.ts';
import type { AppleNativeRequest, AppleNativeResponse } from './functions.ts';

// Pin the browser to the existing localStorage backend at initialization. Do
// not call setPersistence during module startup: that operation temporarily
// removes the shared user and can make a Firestore multi-tab primary reject
// another tab's listeners during reload. Pinning also avoids migrating an
// existing production session while an older bundle is still open in a tab.
export const auth = browser
  ? initializeAuth(app, {
      persistence: browserLocalPersistence,
      popupRedirectResolver: undefined,
    })
  : getAuth(app);

// Migration-rehearsal hook, paired with the one in db.ts.
if (import.meta.env.DEV && import.meta.env.VITE_EMULATOR) {
  connectAuthEmulator(auth, `http://127.0.0.1:${emulatorPorts(import.meta.env).auth}`, { disableWarnings: true });
}

// True when this device holds a signed-in session that Auth is restoring.
// Restoring it waits on the network (Auth re-reads the account, refreshing an
// expired ID token and App Check token first), so the app shell is drawn
// from this alone; nothing acts on the user until onAuthStateChanged says who
// it is, and a session Auth then rejects falls back to sign-in.
export function hasPersistedSession(): boolean {
  return hasPersistedUser(app, localStorage);
}

interface UserStore extends Readable<User | null | undefined> {
  // Firebase mutates the User object in place (reload, token refresh) and
  // onAuthStateChanged stays silent for that; re-emitting the same object
  // is how a changed property such as emailVerified reaches the templates.
  reemit(): void;
}

function createUserStore(): UserStore {
  // `undefined` means Firebase is still restoring the persisted session.
  // Once resolved, the value is either `null` (signed out) or a Firebase user.
  const { subscribe, set } = writable<User | null | undefined>(undefined);
  let current: User | null | undefined = undefined;

  if (browser) {
    onAuthStateChanged(auth, (u) => {
      markLaunch('auth-first', { signedIn: u !== null });
      clearErrors();
      current = u;
      set(u);
      // The record can say verified while the token still says not (see
      // syncVerifiedClaim); a stale claim is a Rules denial on every
      // verified-only path, so it is repaired here rather than left to the
      // hourly token rotation. A failure surfaces like any other auth
      // problem instead of being swallowed.
      if (u !== null) void syncVerifiedClaim(u).then((changed) => { if (changed) set(current); });
    });
  }

  return {
    subscribe,
    reemit: () => set(current),
  };
}

export const user = createUserStore();

export async function signIn(email: string, password: string): Promise<void> {
  await signInWithEmailAndPassword(auth, email, password);
}

export async function signUp(email: string, password: string): Promise<void> {
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  // The account exists and is signed in from here on. A failed send is
  // reported like any other auth failure, and the in-app banner offers a
  // resend, so the sign-up itself is never rolled back over it.
  await sendVerificationEmail(credential.user, window.location.origin);
}

function signedInUser(): User {
  const current = auth.currentUser;
  if (current === null) throw new Error('No signed-in user.');
  return current;
}

export async function resendVerificationEmail(): Promise<void> {
  await sendVerificationEmail(signedInUser(), window.location.origin);
}

// True once the account is verified AND the ID token carries the claim.
export async function confirmEmailVerified(): Promise<boolean> {
  const verified = await refreshVerification(signedInUser());
  if (verified) user.reemit();
  return verified;
}

export async function signOut(): Promise<void> {
  const uid=auth.currentUser?.uid;
  if (uid) {
    const {listOutbox,clearOutbox}=await import('./timerOutbox.ts');
    if ((await listOutbox(uid)).length>0) {
      if ((await listOutbox(uid)).length>0 && !confirm('Some timer operations are still saved on this device. Sign out and discard them? Save their intervals from Time tracking settings first. A remote timer may still be running.')) return;
    }
    await clearOutbox(uid);
  }
  // A shared device must not keep this account's Firestore mirror —
  // books, sessions, the user document — readable in IndexedDB after
  // sign-out (SEC-004; sign-out used to leave the whole cache behind).
  // The clear runs even if the Auth sign-out throws, and always ends in
  // a reload, so a failure can never wedge a signed-out app with the
  // cache intact (review F2). Dynamic import: db.ts imports this module.
  try {
    await firebaseSignOut(auth);
  } finally {
    const { clearLocalData } = await import('./db.ts');
    await clearLocalData();
  }
}


const appleCredential = (token: AppleToken) =>
  new OAuthProvider('apple.com').credential({ idToken: token.idToken, rawNonce: token.rawNonce });

// Dynamic import: the callable client is not part of the launch bundle.
async function appleNativeExchange(request: AppleNativeRequest): Promise<AppleNativeResponse> {
  const { appleNative } = await import('./functions.ts');
  return (await appleNative(request)).data;
}

const appleSession: AppleSession = {
  currentUid: () => auth.currentUser?.uid ?? null,
  web: {
    link: async (token) => {
      await linkWithCredential(signedInUser(), appleCredential(token));
    },
    signIn: async (token) => {
      await signInWithCredential(auth, appleCredential(token));
    },
  },
  native: {
    link: async (token, uid) => {
      await appleNativeExchange({ idToken: token.idToken, rawNonce: token.rawNonce, linkTo: uid });
      // The link was made server-side; the provider list is re-read.
      await signedInUser().reload();
    },
    signIn: async (token) => {
      const response = await appleNativeExchange({ idToken: token.idToken, rawNonce: token.rawNonce });
      if (!('customToken' in response) || typeof response.customToken !== 'string') {
        throw new Error('Apple sign-in returned no session.');
      }
      await signInWithCustomToken(auth, response.customToken);
    },
  },
};

export async function finishApple(token: AppleToken, linkTo?: string): Promise<void> {
  await completeApple(token, linkTo, appleSession);
  if (linkTo !== undefined) user.reemit();
}
