import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {
  compositeIndexKey,
  fieldOverrideKeys,
  firestoreIndexDeletions,
  type CompositeIndexSpec,
  type FieldOverrideSpec,
  type IndexesSpec,
} from '../release-check.ts';

async function indexFile(): Promise<IndexesSpec> {
  return JSON.parse(await readFile('firestore.indexes.json', 'utf8')) as IndexesSpec;
}

// What `firebase firestore:indexes --json` lists for a production that
// holds the file's indexes and overrides: every composite index ends in
// the implicit __name__ field, in the order of its last ordered field, and
// every override carries an explicit ttl.
function asProductionLists(file: IndexesSpec): IndexesSpec {
  return {
    indexes: file.indexes.map((index) => {
      const last = index.fields.filter((field) => field.order !== undefined).at(-1)?.order ?? 'ASCENDING';
      return {...index, fields: [...index.fields, {fieldPath: '__name__', order: last}]};
    }),
    fieldOverrides: (file.fieldOverrides ?? []).map((override) => ({...override, ttl: override.ttl ?? false})),
  };
}

// Production today, per the owner's diff of 2026-12-11: the file's indexes
// in production's shape, less one index the file adds and production does
// not have yet.
async function productionToday(): Promise<{file: IndexesSpec; production: IndexesSpec}> {
  const file = await indexFile();
  const production = asProductionLists(file);
  production.indexes = production.indexes.slice(1);
  return {file, production};
}

test('production as listed today matches the file: no deletions', async () => {
  const {file, production} = await productionToday();
  assert.ok(production.indexes.every((index) => index.fields.at(-1)?.fieldPath === '__name__'));
  assert.ok(production.fieldOverrides?.some((override) => override.ttl === false));
  assert.deepEqual(firestoreIndexDeletions(production, file), []);
  // The file lists more than production: an index this release creates.
  assert.ok(file.indexes.length > production.indexes.length);
});

test('the implicit __name__ suffix takes the last ordered field\'s direction', () => {
  const base: CompositeIndexSpec = {
    collectionGroup: 'updates',
    queryScope: 'COLLECTION_GROUP',
    fields: [{fieldPath: 'owner', order: 'ASCENDING'}, {fieldPath: 'createdAt', order: 'DESCENDING'}],
  };
  const implicit = compositeIndexKey(base);
  assert.equal(implicit, 'composite index updates COLLECTION_GROUP (owner ASCENDING, createdAt DESCENDING, __name__ DESCENDING)');
  assert.equal(compositeIndexKey({...base, fields: [...base.fields, {fieldPath: '__name__', order: 'DESCENDING'}]}), implicit);
  // A __name__ in the other direction is another index.
  assert.notEqual(compositeIndexKey({...base, fields: [...base.fields, {fieldPath: '__name__', order: 'ASCENDING'}]}), implicit);
  // An array-contains last field leaves the suffix to the last ordered field.
  assert.equal(
    compositeIndexKey({...base, fields: [{fieldPath: 'owner', order: 'DESCENDING'}, {fieldPath: 'tags', arrayConfig: 'CONTAINS'}]}),
    'composite index updates COLLECTION_GROUP (owner DESCENDING, tags CONTAINS, __name__ DESCENDING)',
  );
  // The API's defaults equal an omitted option; anything else differs.
  assert.equal(compositeIndexKey({...base, apiScope: 'ANY_API', density: 'SPARSE_ALL', multikey: false, unique: false}), implicit);
  assert.notEqual(compositeIndexKey({...base, density: 'DENSE'}), implicit);
  assert.notEqual(compositeIndexKey({...base, apiScope: 'DATASTORE_MODE_API'}), implicit);
  assert.throws(() => compositeIndexKey({...base, fields: [{fieldPath: 'v', vectorConfig: {dimension: 2}}]}), /vector indexes/);
});

test('an omitted ttl is false; an override lists its existence, its indexes and its TTL policy', () => {
  const override: FieldOverrideSpec = {collectionGroup: 'logEvents', fieldPath: 'expiresAt', indexes: []};
  assert.deepEqual(fieldOverrideKeys(override), fieldOverrideKeys({...override, ttl: false}));
  assert.deepEqual(fieldOverrideKeys(override), ['field override logEvents.expiresAt']);
  assert.deepEqual(fieldOverrideKeys({...override, ttl: true, indexes: [{order: 'ASCENDING', queryScope: 'COLLECTION'}]}), [
    'field override logEvents.expiresAt',
    'field override logEvents.expiresAt: ASCENDING COLLECTION',
    'field override logEvents.expiresAt: TTL policy',
  ]);
});

test('a composite index production has and the file lacks refuses the release', async () => {
  const {file, production} = await productionToday();
  production.indexes.push({
    collectionGroup: 'books',
    queryScope: 'COLLECTION',
    fields: [{fieldPath: 'status', order: 'ASCENDING'}, {fieldPath: 'updatedAt', order: 'DESCENDING'}, {fieldPath: '__name__', order: 'DESCENDING'}],
  });
  const problems = firestoreIndexDeletions(production, file);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /`firebase deploy --force` would delete them/);
  assert.ok(problems[0].includes('composite index books COLLECTION (status ASCENDING, updatedAt DESCENDING, __name__ DESCENDING)'), problems[0]);

  // A production index whose suffix runs the other way is not the file's.
  const flipped = await productionToday();
  const index = flipped.production.indexes[0];
  index.fields[index.fields.length - 1] = {
    fieldPath: '__name__',
    order: index.fields.at(-1)?.order === 'ASCENDING' ? 'DESCENDING' : 'ASCENDING',
  };
  assert.equal(firestoreIndexDeletions(flipped.production, flipped.file).length, 1);
});

test('a field override, a TTL policy or a per-field index the file lacks refuses the release', async () => {
  const missing = await productionToday();
  missing.production.fieldOverrides?.push({collectionGroup: 'sessions', fieldPath: 'expiresAt', ttl: true, indexes: []});
  const [problem] = firestoreIndexDeletions(missing.production, missing.file);
  assert.ok(problem.includes('field override sessions.expiresAt\n'), problem);
  assert.ok(problem.includes('field override sessions.expiresAt: TTL policy'), problem);

  // The file drops a TTL policy production has.
  const ttl = await productionToday();
  const fileTtl = ttl.file.fieldOverrides?.find((override) => override.ttl === true);
  assert.ok(fileTtl !== undefined);
  delete fileTtl.ttl;
  assert.match(firestoreIndexDeletions(ttl.production, ttl.file).join(), new RegExp(`field override ${fileTtl.collectionGroup}\\.${fileTtl.fieldPath}: TTL policy`));

  // Production keeps a per-field index the file's override leaves out.
  const perField = await productionToday();
  const kept = perField.production.fieldOverrides?.find((override) => override.indexes.length > 0);
  assert.ok(kept !== undefined);
  kept.indexes = [...kept.indexes, {order: 'DESCENDING', queryScope: 'COLLECTION'}];
  assert.match(
    firestoreIndexDeletions(perField.production, perField.file).join(),
    new RegExp(`field override ${kept.collectionGroup}\\.${kept.fieldPath}: DESCENDING COLLECTION`),
  );
});

// The guard as `npm run release`, deploy:firestore and deploy:backend run
// it, in a scratch repository holding the committed guard, with a stub
// `npm` first on PATH standing in for the pinned CLI: it records its
// arguments and prints FAKE_INDEXES as `firebase firestore:indexes --json`
// would.
const STUB_NPM = `#!${process.execPath}
const {readFileSync, writeFileSync} = require('node:fs');
writeFileSync(process.env.STUB_ARGS, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({status: 'success', result: JSON.parse(readFileSync(process.env.FAKE_INDEXES, 'utf8'))}));
`;

test('release-guard --firestore-indexes reads production with the pinned CLI and refuses on drift', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'release-guard-indexes-'));
  try {
    await mkdir(join(dir, 'cloudflare'));
    await mkdir(join(dir, 'bin'));
    for (const file of ['release-guard.ts', 'release-check.ts', 'migrate-lib.ts', 'cloudflare/worker.ts', 'firestore.indexes.json', '.firebaserc', '.gitignore']) {
      await copyFile(file, join(dir, file));
    }
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    await writeFile(join(dir, 'bin/npm'), STUB_NPM, {mode: 0o755});
    const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'});
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'guard');
    const scratch = await mkdtemp(join(tmpdir(), 'release-guard-stub-'));
    const argsFile = join(scratch, 'args.json');
    const indexesFile = join(scratch, 'indexes.json');
    const guard = (...flags: string[]) => {
      const env = {...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, STUB_ARGS: argsFile, FAKE_INDEXES: indexesFile};
      try {
        return {ok: true, out: execFileSync(process.execPath, ['release-guard.ts', ...flags], {cwd: dir, env, encoding: 'utf8', stdio: 'pipe'})};
      } catch (error) {
        return {ok: false, out: String((error as {stderr: string}).stderr)};
      }
    };
    try {
      const {production} = await productionToday();
      await writeFile(indexesFile, JSON.stringify(production));
      const passed = guard('--firestore-indexes');
      assert.equal(passed.ok, true, passed.out);
      assert.match(passed.out, /production has no Firestore index or field override that firestore\.indexes\.json lacks/);
      const project = (JSON.parse(await readFile('.firebaserc', 'utf8')) as {projects: {default: string}}).projects.default;
      const args = JSON.parse(await readFile(argsFile, 'utf8')) as string[];
      assert.deepEqual(args.slice(0, 10), [
        'exec', '--yes', '--package', 'firebase-tools@15.24.0', '--', 'firebase', 'firestore:indexes', '--project', project, '--account',
      ]);
      assert.equal(args.at(-1), '--json');

      production.fieldOverrides?.push({collectionGroup: 'sessions', fieldPath: 'expiresAt', ttl: true, indexes: []});
      await writeFile(indexesFile, JSON.stringify(production));
      const refused = guard('--firestore-indexes');
      assert.equal(refused.ok, false);
      assert.match(refused.out, /release refused:[\s\S]*`firebase deploy --force` would delete them[\s\S]*field override sessions\.expiresAt: TTL policy/);

      // Without the flag the guard does not read production at all.
      await rm(argsFile);
      assert.equal(guard().ok, true);
      await assert.rejects(readFile(argsFile, 'utf8'), {code: 'ENOENT'});
      assert.match(guard('--firestore-index').out, /unknown arguments --firestore-index/);
    } finally {
      await rm(scratch, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
