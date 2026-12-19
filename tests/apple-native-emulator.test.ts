import './setup.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  OAuthProvider,
  signInWithCredential,
  signInWithCustomToken,
  signOut,
} from 'firebase/auth';
import type { Auth } from 'firebase/auth';

// The iPhone shell's Apple sign-in (functions/src/appleNative.ts) against
// the Auth emulator: the Admin SDK calls the exchange makes, and the claim
// the design rests on — an Apple user attached by the exchange is the same
// `apple.com` identity the web popup signs in with.

// The Auth emulator files a browser SDK's requests under the project it was
// started for, so the Admin app is pointed at that one too.
const PROJECT_ID = 'book-tracker-rules-test';
const requireFunctions = createRequire(new URL('../functions/package.json', import.meta.url));
// Declared here, not imported: the Functions sources are CommonJS and are
// not part of this program.
type Identity = { sub: string; email: string | null; emailVerified: boolean };
type Accounts = { readonly __accounts: unique symbol };
const apple = requireFunctions('./lib/functions/src/appleNative') as {
  adminAppleAccounts(auth: unknown): Accounts;
  linkAppleIdentity(uid: string, identity: Identity, accounts: Accounts): Promise<{ linked: true }>;
  signInWithAppleIdentity(identity: Identity, accounts: Accounts): Promise<{ customToken: string }>;
};
const { initializeApp: initializeAdminApp } = requireFunctions('firebase-admin/app') as typeof import('firebase-admin/app');
const { getAuth: getAdminAuth } = requireFunctions('firebase-admin/auth') as typeof import('firebase-admin/auth');

const admin = getAdminAuth(initializeAdminApp({ projectId: PROJECT_ID }, 'apple-native-emulator'));
const accounts = apple.adminAppleAccounts(admin);

function client(t: { after(fn: () => unknown): void }): Auth {
  const app = initializeApp({ projectId: PROJECT_ID, apiKey: 'test-key' }, randomUUID());
  t.after(() => deleteApp(app));
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  return auth;
}

const appleUser = () => `00${randomUUID().replaceAll('-', '')}.0001`;
const address = () => `${randomUUID()}@example.com`;
const providers = async (uid: string) => (await admin.getUser(uid)).providerData.map((provider) => provider.providerId).sort();

// What the web popup hands Firebase: an Apple ID token for this Apple
// user. The emulator reads an unsigned token's claims.
function webAppleCredential(sub: string, email: string) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const idToken = `${part({ alg: 'none', typ: 'JWT' })}.${part({
    iss: 'https://appleid.apple.com',
    aud: 'com.ankile.booktracker.web',
    sub,
    email,
    email_verified: true,
  })}.`;
  return new OAuthProvider('apple.com').credential({ idToken });
}

async function refusal(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return (error as { details?: { reason?: unknown } }).details?.reason;
  }
  return 'ok';
}

test('Connect Apple from the app gives the account the identity the web popup signs in with', async (t) => {
  const auth = client(t);
  const email = address();
  const sub = appleUser();
  const { user } = await createUserWithEmailAndPassword(auth, email, 'valid-test-password');
  assert.deepEqual(user.providerData.map((provider) => provider.providerId), ['password']);

  assert.deepEqual(
    await apple.linkAppleIdentity(user.uid, { sub, email: 'relay@privaterelay.appleid.com', emailVerified: true }, accounts),
    { linked: true },
  );
  assert.deepEqual(await providers(user.uid), ['apple.com', 'password']);
  assert.equal((await admin.getUser(user.uid)).email, email, 'the account keeps its own address');
  // What /me reads to show "Apple connected" once the page reloads the user.
  await user.reload();
  assert.deepEqual(user.providerData.map((provider) => provider.providerId).sort(), ['apple.com', 'password']);

  // From the app: the exchange's sign-in token is for that account.
  await signOut(auth);
  const { customToken } = await apple.signInWithAppleIdentity({ sub, email: null, emailVerified: false }, accounts);
  assert.equal((await signInWithCustomToken(auth, customToken)).user.uid, user.uid);

  // From the web: the popup's credential for the same Apple user lands on
  // the same account instead of creating a second library.
  await signOut(auth);
  const web = await signInWithCredential(auth, webAppleCredential(sub, 'relay@privaterelay.appleid.com'));
  assert.equal(web.user.uid, user.uid);
});

test('an account connected on the web is the one the app signs in to', async (t) => {
  const auth = client(t);
  const sub = appleUser();
  const web = await signInWithCredential(auth, webAppleCredential(sub, address()));
  await signOut(auth);

  const { customToken } = await apple.signInWithAppleIdentity({ sub, email: null, emailVerified: false }, accounts);
  assert.equal((await signInWithCustomToken(auth, customToken)).user.uid, web.user.uid);
  // Connecting it again from the app is a no-op, and it cannot be given to
  // another account.
  assert.deepEqual(await apple.linkAppleIdentity(web.user.uid, { sub, email: null, emailVerified: false }, accounts), { linked: true });
  await signOut(auth);
  const other = await createUserWithEmailAndPassword(auth, address(), 'valid-test-password');
  assert.equal(
    await refusal(apple.linkAppleIdentity(other.user.uid, { sub, email: null, emailVerified: false }, accounts)),
    'apple-in-use',
  );
  assert.deepEqual(await providers(other.user.uid), ['password']);
});

test('Continue with Apple from the app creates a verified account for a new Apple user', async (t) => {
  const auth = client(t);
  const email = address();
  const sub = appleUser();
  const { customToken } = await apple.signInWithAppleIdentity({ sub, email, emailVerified: true }, accounts);
  const { user } = await signInWithCustomToken(auth, customToken);
  const record = await admin.getUser(user.uid);
  assert.equal(record.email, email);
  assert.equal(record.emailVerified, true);
  assert.deepEqual(record.providerData.map((provider) => [provider.providerId, provider.uid]), [['apple.com', sub]]);
  // The data endpoints read the verified flag from the ID token.
  assert.equal((await user.getIdTokenResult()).claims.email_verified, true);

  // The second sign-in is the same account, not another one.
  const again = await apple.signInWithAppleIdentity({ sub, email, emailVerified: true }, accounts);
  assert.equal((await signInWithCustomToken(auth, again.customToken)).user.uid, user.uid);
});

test('an Apple user whose email belongs to a password account is not signed in to it', async (t) => {
  const auth = client(t);
  const email = address();
  const { user } = await createUserWithEmailAndPassword(auth, email, 'valid-test-password');
  assert.equal(
    await refusal(apple.signInWithAppleIdentity({ sub: appleUser(), email, emailVerified: true }, accounts)),
    'email-in-use',
  );
  assert.deepEqual(await providers(user.uid), ['password']);
});

test('an account created without its link is adopted, and a deleted account cannot connect', async (t) => {
  const auth = client(t);
  const email = address();
  const sub = appleUser();
  // What a failed link leaves behind: the address, no way to sign in.
  const stranded = await admin.createUser({ email, emailVerified: true });
  const { customToken } = await apple.signInWithAppleIdentity({ sub, email, emailVerified: true }, accounts);
  assert.equal((await signInWithCustomToken(auth, customToken)).user.uid, stranded.uid);
  assert.deepEqual(await providers(stranded.uid), ['apple.com']);

  await admin.deleteUser(stranded.uid);
  assert.equal(
    await refusal(apple.linkAppleIdentity(stranded.uid, { sub: appleUser(), email: null, emailVerified: false }, accounts)),
    'account-inactive',
  );
});
