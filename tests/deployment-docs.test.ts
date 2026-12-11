import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const readmeUrl = new URL('../README.md', import.meta.url);
const migrationsUrl = new URL('../MIGRATIONS.md', import.meta.url);
const packageUrl = new URL('../package.json', import.meta.url);
const functionsPackageUrl = new URL('../functions/package.json', import.meta.url);
const firebaseRcUrl = new URL('../.firebaserc', import.meta.url);
const functionsIndexUrl = new URL('../functions/src/index.ts', import.meta.url);
const progressMigrationUrl = new URL('../scripts/migrations/migrate-reading-progress-sources.ts', import.meta.url);
const firestoreIndexesUrl = new URL('../firestore.indexes.json', import.meta.url);

function section(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.notEqual(startIndex, -1, `missing ${start}`);
  assert.notEqual(endIndex, -1, `missing ${end}`);
  return source.slice(startIndex, endIndex);
}

function assertOrdered(source: string, values: string[]): void {
  let previousIndex = -1;
  for (const value of values) {
    const index = source.indexOf(value, previousIndex + 1);
    assert.notEqual(index, -1, `missing documented step: ${value}`);
    assert.ok(index > previousIndex, `documented step is out of order: ${value}`);
    previousIndex = index;
  }
}

async function deployedFunctionNames(indexSource: string): Promise<string[]> {
  const namespaceMatches = [...indexSource.matchAll(
    /exports\.([A-Za-z0-9_]+)\s*=\s*require\("\.\/([^"/]+)"\)/g,
  )];
  const namespaces = new Set(namespaceMatches.map((match) => match[1]));
  const names = [...indexSource.matchAll(/exports\.([A-Za-z0-9_]+)\s*=/g)]
    .map((match) => match[1])
    .filter((name) => !namespaces.has(name));

  for (const [, namespace, moduleName] of namespaceMatches) {
    const moduleSource = await readFile(
      new URL(`../functions/src/${moduleName}.ts`, import.meta.url),
      'utf8',
    );
    for (const match of moduleSource.matchAll(/exports\.([A-Za-z0-9_]+)\s*=/g)) {
      names.push(`${namespace}-${match[1]}`);
    }
  }
  return names;
}

test('public operational docs omit deployment and operator identifiers', async () => {
  const [readme, migrations, firebaseRc, functionsIndex] = await Promise.all([
    readFile(readmeUrl, 'utf8'),
    readFile(migrationsUrl, 'utf8'),
    readFile(firebaseRcUrl, 'utf8'),
    readFile(functionsIndexUrl, 'utf8'),
  ]);
  const publicDocs = `${readme}\n${migrations}`;
  const projects = Object.values(
    (JSON.parse(firebaseRc) as { projects?: Record<string, string> }).projects ?? {},
  );
  const functionNames = await deployedFunctionNames(functionsIndex);

  for (const identifier of [...projects, ...functionNames]) {
    assert.ok(!publicDocs.includes(identifier), `public docs expose backend identifier ${identifier}`);
  }
  assert.doesNotMatch(publicDocs, /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  assert.doesNotMatch(publicDocs, /\bgcloud\s+/i);
  assert.doesNotMatch(publicDocs, /--account(?:=|\s)/i);
  assert.doesNotMatch(publicDocs, /\b(?:maxInstances|minInstances|serviceAccountEmail)\b/);
  assert.doesNotMatch(publicDocs, /FUNCTIONS_CONFIG_EXPORT|runtime config export/i);
});

test('the README documents the current routine release without completed migrations', async () => {
  const readme = await readFile(readmeUrl, 'utf8');
  const deployment = section(readme, '## Deployment', '## Project layout');

  assertOrdered(deployment, [
    'npm test',
    'npm run build',
    'node docs/architecture/verify.ts',
    'Commit the source and generated artifacts',
    'npm run validate',
    'artifact checks compare',
    'npm run release',
    'npm run pages:deploy',
    'npm run deploy:backend',
    'firebase-tools@15.24.0',
    'npm run pages:purge',
    'npm run release:verify',
    'npm run release:guard',
  ]);
  assert.match(deployment, /refuses a working tree with\s+staged, unstaged or untracked changes/i);
  assert.match(deployment, /carries the live release's bundle files into the upload/i);
  // A purge-step failure leaves both sides live: the token is checked first,
  // and the README says how to finish the release.
  assert.match(deployment, /guard also refuses to start\s+without `CLOUDFLARE_API_TOKEN`/);
  assert.ok(deployment.includes('npm run pages:purge && npm run release:verify'), 'the purge recovery command');
  assert.match(deployment, /fails\s+only on the edge's copy of a profile[\s\S]*?wait up to five minutes[\s\S]*?rerun `npm run\s+release:verify`/);
  assert.match(deployment, /first release after this change, confirm it[\s\S]*?before and just after\s+`pages:purge`/);
  assert.match(deployment, /reads those too\s+and refuses one that sets `THREEGGLE_LOCAL_MODE`/);
  assert.match(deployment, /site and the public profile renderer are coupled/i);
  assert.match(deployment, /release both together,\s+never one\s+by\s+itself/i);
  assert.match(deployment, /site-only release[\s\S]*blank/i);
  assert.match(deployment, /release:verify`?\s+fails in that state/i);
  assert.match(deployment, /retired Firebase Hosting\s+site, which only redirects/i);
  assert.doesNotMatch(deployment, /migrate-timer-claims|migrate-reading-progress-sources/i);
  assert.doesNotMatch(deployment, /7-day|old-bundle overlap|let old in-flight invocations drain/i);
  assert.doesNotMatch(deployment, /functions:config:export|--force/i);
});

test('local setup is emulator-first and refuses repository reinitialization', async () => {
  const readme = await readFile(readmeUrl, 'utf8');
  const setup = section(readme, '## Set up the repository', '## Testing');

  assert.match(setup, /Do not run\s+`firebase init`/i);
  assertOrdered(setup, [
    'npm --prefix functions run serve',
    'VITE_EMULATOR=1 npm run dev',
    'Plain `npm run dev` does not enable the emulators',
  ]);
});

test('book metadata docs describe field-specific live precedence and validated writes', async () => {
  const readme = await readFile(readmeUrl, 'utf8');
  const metadata = section(readme, '## Book metadata', '## Requirements');

  assert.match(metadata, /Metadata precedence is field-specific/i);
  assert.match(metadata, /Cover \| Metered catalog \| Open catalog, then national catalog/);
  assert.match(metadata, /Publisher and publication date \| Open catalog \| Metered catalog, then national catalog/);
  assert.match(metadata, /Firestore Rules allowlist the book\s+fields, validate their types and sizes/i);
  assert.doesNotMatch(metadata, /blanket write access/i);
});

test('catalog queries have the required collection-group and pagination indexes', async () => {
  const parsed = JSON.parse(await readFile(firestoreIndexesUrl, 'utf8')) as {
    indexes: Array<{
      collectionGroup: string;
      queryScope: string;
      fields: Array<{fieldPath: string; order: string}>;
    }>;
    fieldOverrides: Array<{
      collectionGroup: string;
      fieldPath: string;
      indexes: Array<{order?: string; arrayConfig?: string; queryScope?: string}>;
    }>;
  };

  for (const fieldPath of ['workId', 'editionId']) {
    const override = parsed.fieldOverrides.find((entry) =>
      entry.collectionGroup === 'books' && entry.fieldPath === fieldPath);
    assert.ok(override, `missing books.${fieldPath} field override`);
    assert.equal(override.indexes.some((entry) =>
      entry.order === 'ASCENDING' && entry.queryScope === 'COLLECTION_GROUP'), true);
  }
  // mergeAuthors leaves personal books untouched (they resolve through the
  // merged alias), so no collection-group index on books.authorIds exists;
  // an override reappearing here means a book fan-out query came back.
  assert.equal(parsed.fieldOverrides.some((entry) =>
    entry.collectionGroup === 'books' && entry.fieldPath === 'authorIds'), false,
  'unexpected books.authorIds field override');

  assert.equal(parsed.indexes.some((index) =>
    index.collectionGroup === 'workTitleIndex' && index.queryScope === 'COLLECTION' &&
    index.fields[0]?.fieldPath === 'status' && index.fields[0]?.order === 'ASCENDING' &&
    index.fields[1]?.fieldPath === 'titleKey' && index.fields[1]?.order === 'ASCENDING'), true,
  'missing active title-prefix composite index');
  // The work-reader page (`where('workId', 'in', ...)` ordered by document
  // id) needs no composite index: one equality plus __name__ ascending is
  // exactly what the automatic single-field index on workId stores.
  assert.equal(parsed.indexes.some((index) => index.collectionGroup === 'sharedWorkOwners'), false,
  'redundant sharedWorkOwners composite index');
});

test('migration docs mark one-time rollouts complete and prescribe idempotency', async () => {
  const migrations = await readFile(migrationsUrl, 'utf8');

  assert.match(migrations, /migrate-timer-claims\.ts[^\n]*Completed historical rollout[^\n]*Do not rerun during deployment/i);
  assert.match(migrations, /migrate-reading-progress-sources\.ts[^\n]*Completed historical rollout/i);
  assert.match(migrations, /proposed waiting period was superseded[^\n]*completed in the same release window/i);
  assert.match(migrations, /strict-TypeScript[\s\S]*?rollouts are complete/i);
  assert.equal(
    migrations.match(/node scripts\/migrations\/<migration>\.ts --prod --apply/g)?.length,
    2,
    'the production procedure must prove an idempotent second apply',
  );
  assertOrdered(migrations, [
    'node scripts/migrations/<migration>.ts --prod',
    'node db-snapshot.ts --prod',
    'node scripts/migrations/<migration>.ts --prod --apply',
    'node db-audit.ts --prod',
  ]);
});

test('README lists every package script', async () => {
  const [readme, rootPackage, functionsPackage] = await Promise.all([
    readFile(readmeUrl, 'utf8'),
    readFile(packageUrl, 'utf8'),
    readFile(functionsPackageUrl, 'utf8'),
  ]);
  const rootScripts = Object.keys(
    (JSON.parse(rootPackage) as { scripts: Record<string, string> }).scripts,
  );
  const functionsScripts = Object.keys(
    (JSON.parse(functionsPackage) as { scripts: Record<string, string> }).scripts,
  );

  for (const script of rootScripts) {
    const command = script === 'test' ? '`npm test`' : `\`npm run ${script}\``;
    assert.ok(readme.includes(command), `README omits root script ${script}`);
  }
  for (const script of functionsScripts) {
    const command = script === 'test'
      ? '`npm --prefix functions test`'
      : script === 'start'
        ? '`npm --prefix functions start`'
        : `\`npm --prefix functions run ${script}\``;
    assert.ok(readme.includes(command), `README omits Functions script ${script}`);
  }
});

test('every Firebase CLI invocation in the public README pins one version', async () => {
  const readme = await readFile(readmeUrl, 'utf8');
  const invocations = readme
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .filter((line) => /^\s*(npm exec|npx|firebase)\b/.test(line) && /\bfirebase\s+/.test(line));

  assert.ok(invocations.length >= 1, 'expected a documented Firebase CLI invocation');
  for (const line of invocations) {
    assert.match(line, /firebase-tools@15\.24\.0/, `unpinned Firebase CLI: ${line.trim()}`);
  }
});

test('the progress migration traverses phantom users and logs its transaction patch', async () => {
  const migration = await readFile(progressMigrationUrl, 'utf8');
  assert.match(migration, /collection\('users'\)\.listDocuments\(\)/);

  const transaction = migration.indexOf('const appliedPatch = await db.runTransaction');
  const appliedLog = migration.indexOf('appliedPatch.currentPageUpdateId', transaction);
  assert.notEqual(transaction, -1, 'apply mode must return the patch chosen inside the transaction');
  assert.ok(appliedLog > transaction, 'apply mode must log the transaction-applied patch');
});

test('the release script guards, deploys both sides, purges the edge, then verifies', async () => {
  const scripts = (JSON.parse(await readFile(packageUrl, 'utf8')) as {scripts: Record<string, string>}).scripts;
  assert.equal(
    scripts.release,
    'npm run pages:deploy && npm run deploy:backend && npm run pages:purge && npm run release:verify',
  );
  // Each deploy refuses an uncommitted tree before it builds or uploads anything.
  assert.match(scripts['pages:deploy'], /^npm run release:guard && /);
  assert.match(scripts['deploy:backend'], /^npm run release:guard && /);
  assert.doesNotMatch(scripts['pages:deploy'], /--commit-dirty/);
  assert.equal(scripts['release:guard'], 'node release-guard.ts');
  assert.equal(scripts['pages:purge'], 'node purge-edge.ts');
});

test('one-off migrations live under scripts/migrations, not the repository root', async () => {
  const {readdir} = await import('node:fs/promises');
  const root = await readdir(new URL('../', import.meta.url));
  const stragglers = root.filter((name) =>
    /^migrate-.*\.ts$/.test(name) && name !== 'migrate-lib.ts' || /-backfill\.ts$/.test(name));
  assert.deepEqual(stragglers, []);
});
