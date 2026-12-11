import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, FirebaseError, initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
  signOut,
} from 'firebase/auth';
import { describeAuthFailure } from '../src/lib/utils/authFailure.ts';

test('a real Auth emulator rejection reaches the safe failure classifier', async (t) => {
  const app = initializeApp({ projectId: 'book-tracker-rules-test', apiKey: 'test-key' }, randomUUID());
  t.after(() => deleteApp(app));
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  const email = `${randomUUID()}@example.com`;

  await createUserWithEmailAndPassword(auth, email, 'valid-test-password');
  await signOut(auth);
  let failure: FirebaseError | null = null;
  await assert.rejects(
    signInWithEmailAndPassword(auth, email, 'wrong-test-password'),
    (error: unknown) => {
      assert.ok(error instanceof FirebaseError);
      failure = error;
      return true;
    },
  );

  assert.ok(failure);
  assert.deepEqual(describeAuthFailure(failure), {
    userMessage: 'The email address or password is incorrect.',
  });
});
