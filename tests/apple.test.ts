import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { appleAvailable, authorizeApple } from '../src/lib/firebase/apple.ts';

const origin = 'https://book.ankile.com';
test('the iPhone shell passes the digest to Apple and leaves the verifier with Firebase', async () => {
  let digest = '';
  const bookTrackerApple = { postMessage: async (nonce: string) => { digest = nonce; return 'native-token'; } };
  Object.assign(globalThis, { location: { origin }, window: { webkit: { messageHandlers: { bookTracker: {}, bookTrackerApple } } } });
  const result = await authorizeApple();
  assert.equal(result?.idToken, 'native-token');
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
  assert.equal(nonce, createHash('sha256').update(result!.rawNonce).digest('hex'));
  auth.signIn = async () => Promise.reject({ error: 'popup_closed_by_user' });
  assert.equal(await authorizeApple(), null);
  Object.assign(globalThis, { location: { origin: 'https://preview.example.org' } });
  assert.equal(appleAvailable(), false);
});
