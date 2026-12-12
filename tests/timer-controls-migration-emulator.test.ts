import './setup.ts';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// migrate-retire-timer-write-version.ts rehearsal: the retired writer switch
// leaves configuration/timeTracking, the Threeggle kill switch stays as it
// was, a dry run writes nothing, a malformed document crashes before any
// write, and a rerun finds nothing to do. Runs on the migrate-lib namespace
// (the real project id keyed into the emulator); no other rules-suite test
// touches that namespace's configuration document.
const functionsRequire = createRequire(new URL('../functions/package.json', import.meta.url));
const { getFirestore } = functionsRequire('firebase-admin/firestore') as {
  getFirestore: (app: unknown) => import('firebase-admin/firestore').Firestore;
};
const { initializeApp } = functionsRequire('firebase-admin/app') as {
  initializeApp: (options: { projectId: string }, name: string) => unknown;
};

const db = getFirestore(initializeApp({ projectId: 'book-tracker-d8f24' }, `timer-controls-migration-${Date.now()}`));
const controls = db.doc('configuration/timeTracking');
const root = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('../scripts/migrations/migrate-retire-timer-write-version.ts', import.meta.url));
const migrate = (...flags: string[]) => spawnSync('node', [script, ...flags], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env },
});

test('the timer-controls migration deletes timerWriteVersion and keeps the Threeggle kill switch', async () => {
  await controls.set({ timerWriteVersion: 2, threeggleEnabled: true });

  const dry = migrate();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /TARGET: emulator/);
  assert.match(dry.stdout, /^DRY configuration\/timeTracking timerWriteVersion=2 threeggleEnabled=true \(kept\)$/m);
  assert.deepEqual((await controls.get()).data(), { timerWriteVersion: 2, threeggleEnabled: true });

  const applied = migrate('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /^RETIRE configuration\/timeTracking/m);
  assert.deepEqual((await controls.get()).data(), { threeggleEnabled: true });

  const again = migrate('--apply');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already retired/);
  assert.deepEqual((await controls.get()).data(), { threeggleEnabled: true });

  // A disabled kill switch stays disabled.
  await controls.set({ timerWriteVersion: 1, threeggleEnabled: false });
  assert.equal(migrate('--apply').status, 0);
  assert.deepEqual((await controls.get()).data(), { threeggleEnabled: false });

  // A malformed document is a bug to surface, not to rewrite.
  await controls.set({ timerWriteVersion: 2, threeggleEnabled: 'yes' });
  const malformedDry = migrate();
  assert.notEqual(malformedDry.status, 0);
  assert.match(malformedDry.stderr, /timer controls/);
  const malformed = migrate('--apply');
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /timer controls/);
  assert.deepEqual((await controls.get()).data(), { timerWriteVersion: 2, threeggleEnabled: 'yes' });

  await controls.delete();
  const absent = migrate('--apply');
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /absent: nothing to retire/);
  assert.equal((await controls.get()).exists, false);
});
