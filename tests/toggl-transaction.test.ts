import './setup.ts';

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';

// The legacy Toggl credential callable against the emulator. The v1 timer
// functions this file also covered (start, clearstopping and the togglQueue
// sync trigger) are retired.
const functionsRequire = createRequire(new URL('../functions/package.json', import.meta.url));
const { getFirestore, Timestamp } = functionsRequire('firebase-admin/firestore') as {
  getFirestore: (databaseId?: string) => import('firebase-admin/firestore').Firestore;
  Timestamp: typeof import('firebase-admin/firestore').Timestamp;
};
const deployed = functionsRequire('./lib/functions/src') as {
  toggl: {
    savetoken: {
      run: (
        data: { token: string },
        context: { auth: { uid: string; token: Record<string, unknown> } },
      ) => Promise<{ workspaceId: number; projectId: number }>;
    };
  };
};

const db = getFirestore();
// The credential store (SEC-004): savetoken stages revisions here.
const secretsDb = getFirestore('secrets');
const uid = `toggl-transaction-${Date.now()}`;
const userRef = db.doc(`users/${uid}`);
const togglSecret = (forUid: string) => secretsDb.doc(`togglTokens/${forUid}`);

after(async () => {
  await db.recursiveDelete(userRef);
  await togglSecret(uid).delete();
});

test('legacy token setup stages a revision once and cannot override an explicit choice', async (t) => {
  await userRef.set({uid,email:'timer@example.test'});
  const quotaRef=userRef.collection('functionQuotas').doc('timeTrackingConnection');
  await quotaRef.delete();
  let fetchCalls=0;
  t.mock.method(globalThis,'fetch',async (url: string | URL | Request)=>{
    fetchCalls++;
    return new Response(JSON.stringify(String(url).endsWith('/me') ? {id:42} : [{id:7,workspace_id:6,name:'Reading'}]),{status:200});
  });
  const verified={auth:{uid,token:{email_verified:true}}};
  await assert.rejects(deployed.toggl.savetoken.run({token:'secret'},{auth:{uid,token:{}}}),{code:'failed-precondition'});
  assert.equal(fetchCalls,0);
  assert.deepEqual(await deployed.toggl.savetoken.run({token:'secret'},verified),{workspaceId:6,projectId:7});
  const user=(await userRef.get()).data();
  assert.ok(user);
  assert.equal(user.timeTracking.provider,'toggl');
  assert.equal(user.timeTracking.accountId,'42');
  assert.equal(JSON.stringify(user).includes('secret'),false);
  const staged=secretsDb.doc(`timeTrackingTokens/${uid}/revisions/${user.timeTracking.revision}`);
  assert.equal((await staged.get()).get('apiToken'),'secret');
  assert.equal((await togglSecret(uid).get()).exists,false);
  await assert.rejects(deployed.toggl.savetoken.run({token:'replacement'},verified),{code:'failed-precondition'});
  assert.equal((await staged.get()).get('apiToken'),'secret');
  assert.equal((await secretsDb.collection(`timeTrackingTokens/${uid}/revisions`).get()).size,1);
  await quotaRef.set({windowStartedAt:Timestamp.now(),count:10});
  const before=fetchCalls;
  await assert.rejects(deployed.toggl.savetoken.run({token:'replacement'},verified),{code:'resource-exhausted'});
  assert.equal(fetchCalls,before);
  await db.recursiveDelete(userRef);
  await secretsDb.recursiveDelete(secretsDb.doc(`timeTrackingTokens/${uid}`));
});
