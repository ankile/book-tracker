import './setup.ts';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// db-audit.ts legacy Toggl credential detection (SEC-004): a client-readable
// users/{uid}.toggl.apiToken is reported without ever printing the secret,
// while a status-only mirror paired with secrets:togglTokens/{uid} is clean.
const functionsRequire = createRequire(new URL('../functions/package.json', import.meta.url));
const { getFirestore, Timestamp } = functionsRequire('firebase-admin/firestore') as {
  getFirestore: (appOrDatabaseId?: unknown, databaseId?: string) => import('firebase-admin/firestore').Firestore;
  Timestamp: typeof import('firebase-admin/firestore').Timestamp;
};
const { initializeApp } = functionsRequire('firebase-admin/app') as {
  initializeApp: (options: { projectId: string }, name: string) => unknown;
};

const run = `tok${Date.now()}`;
const app = initializeApp({ projectId: 'book-tracker-d8f24' }, `token-audit-${run}`);
const db = getFirestore(app);
const secrets = getFirestore(app, 'secrets');
const root = fileURLToPath(new URL('..', import.meta.url));
const legacy = `legacy-${run}`;
const done = `done-${run}`;

after(async () => {
  await Promise.all([
    db.doc(`users/${legacy}`).delete(),
    db.doc(`users/${done}`).delete(),
    secrets.doc(`togglTokens/${done}`).delete(),
  ]);
});

function runAudit(): string {
  const result = spawnSync('node', [fileURLToPath(new URL('../db-audit.ts', import.meta.url))], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('db-audit flags client-readable legacy Toggl tokens without printing them and accepts status-only mirrors', async () => {
  await Promise.all([
    db.doc(`users/${legacy}`).set({
      uid: legacy,
      email: `${legacy}@example.test`,
      toggl: { apiToken: 'legacy-credential-value', workspaceId: 5, projectId: 6 },
    }),
    db.doc(`users/${done}`).set({
      uid: done,
      email: `${done}@example.test`,
      toggl: { workspaceId: 8, projectId: 9, connectedAt: Timestamp.now() },
    }),
    secrets.doc(`togglTokens/${done}`).set({
      apiToken: 'already-moved',
      workspaceId: 8,
      projectId: 9,
      updatedAt: Timestamp.now(),
    }),
  ]);

  const output = runAudit();
  assert.match(output, new RegExp(`^user\\.toggl-legacy-token users/${legacy}`, 'm'));
  assert.ok(!output.includes('legacy-credential-value'));
  assert.ok(!output.includes('already-moved'));
  assert.doesNotMatch(output, new RegExp(`user\\.toggl-legacy-token users/${done}`));
  assert.doesNotMatch(output, new RegExp(`toggl-secret\\S* secrets:togglTokens/${done}`));
  assert.doesNotMatch(output, new RegExp(`user\\.toggl-status\\S* users/${done}`));
});
