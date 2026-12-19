import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { appleAvailable, authorizeApple, completeApple, describeAppleFailure, nativeAppleRoute } from '../src/lib/firebase/apple.ts';
import type { AppleNativeRequest, AppleNativeResponse, AppleSession, AppleToken } from '../src/lib/firebase/apple.ts';

const origin = 'https://book.ankile.com';
test('the iPhone shell passes the digest to Apple and keeps the verifier in the page', async () => {
  let digest = '';
  const bookTrackerApple = { postMessage: async (nonce: string) => { digest = nonce; return 'native-token'; } };
  Object.assign(globalThis, { location: { origin }, window: { webkit: { messageHandlers: { bookTracker: {}, bookTrackerApple } } } });
  const result = await authorizeApple();
  assert.equal(result?.idToken, 'native-token');
  assert.equal(result?.native, true, 'the bundle-ID token is marked for the server exchange');
  assert.equal(digest, createHash('sha256').update(result!.rawNonce).digest('hex'));
  bookTrackerApple.postMessage = async () => '';
  assert.equal(await authorizeApple(), null);
  Object.assign(globalThis, { window: { webkit: { messageHandlers: { bookTracker: {} } } } });
  assert.equal(appleAvailable(), false);
});

test('web rejects wrong state, accepts the current popup and handles cancellation', async () => {
  let state = '';
  let nonce = '';
  const auth = {
    init(options: { state: string; nonce: string; redirectURI: string; clientId: string }) {
      state = options.state;
      nonce = options.nonce;
      assert.equal(options.clientId, 'com.ankile.booktracker.web');
      assert.equal(options.redirectURI, origin + '/');
    },
    signIn: async () => ({ authorization: { state: 'wrong', id_token: 'wrong-token' } }),
  };
  Object.assign(globalThis, { location: { origin }, window: { AppleID: { auth } } });
  await assert.rejects(authorizeApple(), /changed/);
  auth.signIn = async () => ({ authorization: { state, id_token: 'right-token' } });
  const result = await authorizeApple();
  assert.equal(result?.idToken, 'right-token');
  assert.equal(result?.native, false, 'the Services-ID token goes to Firebase directly');
  assert.equal(nonce, createHash('sha256').update(result!.rawNonce).digest('hex'));
  auth.signIn = async () => Promise.reject({ error: 'popup_closed_by_user' });
  assert.equal(await authorizeApple(), null);
  Object.assign(globalThis, { location: { origin: 'https://preview.example.org' } });
  assert.equal(appleAvailable(), false);
});

function session(currentUid: string | null) {
  const calls: string[] = [];
  const route = (name: string) => ({
    link: async (token: AppleToken, uid: string) => { calls.push(`${name}.link ${token.idToken} ${uid}`); },
    signIn: async (token: AppleToken) => { calls.push(`${name}.signIn ${token.idToken}`); },
  });
  const value: AppleSession = { currentUid: () => currentUid, web: route('web'), native: route('native') };
  return { value, calls };
}

test("the app's token goes to the exchange and the popup's to Firebase, never the other way", async () => {
  const fromApp: AppleToken = { idToken: 'app-token', rawNonce: 'n', native: true };
  const fromPopup: AppleToken = { idToken: 'popup-token', rawNonce: 'n', native: false };

  // Firebase refuses the app's token (its audience is the bundle ID), so
  // handing it to the web route is the failure this routing exists for.
  const connecting = session('owner');
  await completeApple(fromApp, 'owner', connecting.value);
  await completeApple(fromPopup, 'owner', connecting.value);
  assert.deepEqual(connecting.calls, ['native.link app-token owner', 'web.link popup-token owner']);

  const signingIn = session(null);
  await completeApple(fromApp, undefined, signingIn.value);
  await completeApple(fromPopup, undefined, signingIn.value);
  assert.deepEqual(signingIn.calls, ['native.signIn app-token', 'web.signIn popup-token']);
});

test('a session that changed since the tap gets neither a link nor a second sign-in', async () => {
  const token: AppleToken = { idToken: 'app-token', rawNonce: 'n', native: true };
  const switched = session('someone-else');
  await assert.rejects(completeApple(token, 'owner', switched.value), /Account changed/);
  const signedOut = session(null);
  await assert.rejects(completeApple(token, 'owner', signedOut.value), /Account changed/);
  const signedIn = session('owner');
  await assert.rejects(completeApple(token, undefined, signedIn.value), /Already signed in/);
  assert.deepEqual([...switched.calls, ...signedOut.calls, ...signedIn.calls], []);
});

test('each Apple failure gets its own sentence, and an unplanned one is named', () => {
  const inUse = 'This Apple Account is already connected to another reader.';
  const usePassword = 'Log in with your password, then connect Apple in My site → Settings.';
  const otherApple = 'A different Apple Account is already connected.';
  // The popup path reports Firebase codes, the app path the exchange's reasons.
  assert.equal(describeAppleFailure({ code: 'auth/credential-already-in-use' }), inUse);
  assert.equal(describeAppleFailure({ code: 'functions/already-exists', details: { reason: 'apple-in-use' } }), inUse);
  assert.equal(describeAppleFailure({ code: 'auth/account-exists-with-different-credential' }), usePassword);
  assert.equal(describeAppleFailure({ code: 'auth/email-already-in-use' }), usePassword);
  assert.equal(describeAppleFailure({ code: 'functions/already-exists', details: { reason: 'email-in-use' } }), usePassword);
  assert.equal(describeAppleFailure({ code: 'auth/provider-already-linked' }), otherApple);
  assert.equal(describeAppleFailure({ code: 'functions/failed-precondition', details: { reason: 'other-apple-linked' } }), otherApple);
  assert.equal(
    describeAppleFailure({ code: 'functions/failed-precondition', details: { reason: 'no-email' } }),
    'Apple did not share an email address, so no library could be created.',
  );
  assert.equal(
    describeAppleFailure({ code: 'functions/failed-precondition', details: { reason: 'account-inactive' } }),
    'This account is no longer active.',
  );
  assert.equal(describeAppleFailure({ code: 'auth/user-disabled' }), 'This account has been disabled. Contact the administrator for help.');
  // Pop-ups are named only when a pop-up was the problem.
  assert.equal(describeAppleFailure({ error: 'popup_blocked_by_browser' }), 'Allow pop-ups for this site and try again.');
  for (const code of ['auth/network-request-failed', 'functions/unavailable', 'functions/deadline-exceeded']) {
    assert.equal(describeAppleFailure({ code }), 'Could not reach the sign-in service. Please try again.', code);
  }

  // What the phone showed as "Allow pop-ups" on 2026-12-19: Firebase
  // refusing the app's token.
  assert.equal(describeAppleFailure({ code: 'auth/invalid-credential' }), 'Could not use Apple (auth/invalid-credential). Please try again.');
  assert.equal(
    describeAppleFailure({ code: 'functions/invalid-argument', details: { reason: 'apple-token' } }),
    'Could not use Apple (apple-token). Please try again.',
  );
  assert.equal(describeAppleFailure({ error: 'invalid_client' }), 'Could not use Apple (invalid_client). Please try again.');
  for (const unnamed of [new Error('Apple sign-in failed'), 'Apple sign-in failed', null, undefined, { code: 7, details: null }]) {
    assert.equal(describeAppleFailure(unnamed), 'Could not use Apple. Please try again.');
  }
});

function exchangeClient(answer: AppleNativeResponse) {
  const calls: Array<string | AppleNativeRequest> = [];
  const route = nativeAppleRoute({
    exchange: async (request) => { calls.push(request); return answer; },
    refresh: async () => { calls.push('refresh'); },
    startSession: async (customToken) => { calls.push(`session ${customToken}`); },
  });
  return { route, calls };
}

test("Connect in the app names the account, and sign-in names none", async () => {
  const token: AppleToken = { idToken: 'app-token', rawNonce: 'page-nonce', native: true };

  // linkTo is what makes the function connect instead of signing in; the
  // page then re-reads the account to show Apple as connected.
  const connecting = exchangeClient({ linked: true });
  await connecting.route.link(token, 'owner');
  assert.deepEqual(connecting.calls, [{ idToken: 'app-token', rawNonce: 'page-nonce', linkTo: 'owner' }, 'refresh']);

  const signingIn = exchangeClient({ customToken: 'custom-token' });
  await signingIn.route.signIn(token);
  assert.deepEqual(signingIn.calls, [{ idToken: 'app-token', rawNonce: 'page-nonce' }, 'session custom-token']);
  assert.equal('linkTo' in (signingIn.calls[0] as AppleNativeRequest), false);

  // An answer of the other kind is a failure, not a quiet success.
  const noSession = exchangeClient({ linked: true });
  await assert.rejects(noSession.route.signIn(token), /no session/);
  assert.equal(noSession.calls.length, 1);
  const notLinked = exchangeClient({ customToken: 'custom-token' });
  await assert.rejects(notLinked.route.link(token, 'owner'), /not connected/);
  assert.equal(notLinked.calls.length, 1, 'a sign-in token is never used to start a session from Connect');
});
