import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { EXPIRY_SLACK_MS, MIN_PRIMED_MS, PRIME_ATTEMPTS, RENDERED_EDGE_TTL_MS } from '../release-check.ts';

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
    'npm run release:guard -- --firestore-indexes',
    'npm run pages:check',
    'npm run release:appcheck',
    'npm run deploy:firestore',
    'firebase-tools@15.24.0',
    'npm run release:indexes',
    'npm run pages:deploy',
    'npm run deploy:backend',
    'npm run pages:activate',
    'npm run release:verify',
    'None\n   of them asks a question',
    'npm run release:guard',
  ]);
  // The step list, the order table and the script table follow the
  // release script, step for step.
  const scripts = (JSON.parse(await readFile(packageUrl, 'utf8')) as {scripts: Record<string, string>}).scripts;
  const steps = scripts.release.split(' && ').map((step) => step.replace(/^npm run /, ''));
  assert.equal(steps.length, 9);
  const stepList = section(deployment, '7. Release with `npm run release`', 'None\n   of them asks a question');
  assertOrdered(stepList.replace(/\s+/g, ' '), steps.map((step) => `\`npm run ${step}\``));
  const orderTable = section(deployment, 'The order follows what each side needs of the other', 'A release ships only what is committed');
  assertOrdered(orderTable, steps.map((step) => `\`${step}\``));
  const scriptRow = readme.split('\n').find((line) => line.startsWith('| `npm run release` |'));
  assert.ok(scriptRow);
  assertOrdered(scriptRow, steps.map((step) => `\`${step}\``));
  // Each recovery command resumes at the step that stopped.
  assert.ok(deployment.includes('npm run deploy:backend && npm run pages:activate && npm run release:verify'), 'the post-pages:deploy recovery command');
  assert.match(deployment, /accepts that worker while the live edge still\s+serves the staged one/);
  // A stop before the upload may need a fix commit; only the later
  // recovery commands need the same commit.
  const beforeUpload = section(deployment, 'If `npm run release` stops before `pages:deploy` uploads the site', 'If it stops after');
  assert.match(beforeUpload, /commit the fix if it needs one[\s\S]*run `npm run release` again from the resulting\s+commit/);
  assert.doesNotMatch(beforeUpload, /same commit/);
  // Only the steps that deploy nothing come before "before anything is
  // deployed", and the README says what can still stop a release later.
  const order = section(deployment, 'The order follows what each side needs of the other', 'A release ships only what is committed');
  const claims = order.split('\n').filter((line) => line.includes('before anything is deployed'));
  assert.deepEqual(claims.map((line) => line.split(' | ')[0]), ['| `release:guard -- --firestore-indexes`', '| `pages:check`']);
  assert.ok(steps.indexOf('pages:check') < steps.indexOf('release:appcheck'), 'pages:check runs before the first production write');
  assert.match(order, /a later step can still stop a release once the\s+Firestore rules and indexes are live/);
  assert.match(deployment, /`pages:check`, `pages:deploy` and\s+`pages:activate` use the operator's own wrangler login/);
  assert.match(deployment, /waits until every entry it read\s+has expired, not only the short one, and primes again/);
  assert.match(deployment, /first read\s+hits and whose second read misses \(the entry expired or was evicted, or\s+another edge location answered\) is a short priming too/);
  assert.match(deployment, /refuses when\s+neither read of a path carries an `Age` header/);
  // The waits the README promises are the ones the constants make: each
  // waits out the edge's TTL plus the slack, and a refusal comes after
  // every attempt but the last has waited.
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];
  const waitMinutes = Math.round((RENDERED_EDGE_TTL_MS + EXPIRY_SLACK_MS) / 60_000);
  const refusalMinutes = Math.round(((PRIME_ATTEMPTS - 1) * (RENDERED_EDGE_TTL_MS + EXPIRY_SLACK_MS)) / 60_000);
  assert.match(
    deployment,
    new RegExp(`Each wait lasts up to about ${words[waitMinutes]} minutes \\(the edge's TTL plus\\s+a few seconds\\), so a refusal can take about ${words[refusalMinutes]}\\.`),
  );
  assert.match(deployment, new RegExp(`After ${words[PRIME_ATTEMPTS]} short primings\\s+it refuses`));
  assert.equal(MIN_PRIMED_MS % 60_000, 0);
  assert.match(deployment, new RegExp(`When they last less\\s+than ${words[MIN_PRIMED_MS / 60_000]} minutes more, \`pages:activate\` waits`));
  // The wrangler login's remedy, since wrangler's own error asks for a
  // token, with the wrangler every Pages step pins.
  const loginScript = (JSON.parse(await readFile(packageUrl, 'utf8')) as {scripts: Record<string, string>}).scripts['pages:login'];
  const wrangler = /wrangler@\S+/.exec(loginScript)?.[0];
  assert.ok(wrangler !== undefined, loginScript);
  assert.match(
    deployment,
    new RegExp(`log in instead with\\s+\`npm exec --package ${wrangler.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -- wrangler login\``),
    `the README's login remedy names ${wrangler}`,
  );
  // Activation's own login check, which the script pins below.
  assert.match(readme, /\| `npm run pages:activate` \| Check the wrangler login \(`pages:login`\), so a lapsed one stops it before minutes of priming/);
  assert.match(deployment, /refuses a working tree with\s+staged, unstaged or untracked changes/i);
  assert.match(deployment, /carries the live release's bundle files into the upload/i);
  // No purge and no Cloudflare API token: the edge reads through a
  // per-release key, and a release stopped before activation is finished
  // from the same commit.
  assert.doesNotMatch(readme, /pages:purge|CLOUDFLARE_API_TOKEN|purge-edge/);
  assert.match(deployment, /every renderer request carries\s+the worker's release key as a fixed query parameter/);
  assert.match(deployment, /cached under that staged key only/);
  assert.ok(deployment.includes('npm run pages:activate && npm run release:verify'), 'the activation recovery command');
  // deploy:backend runs unattended; README says why --force is safe and needed.
  assert.ok(deployment.includes('npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --force'));
  assert.match(deployment, /required to deploy event triggers that declare\s+`retry: true`, and to delete a function that was removed from source/);
  // --force also deletes Firestore indexes and field overrides the file
  // lacks; the README says so, and that the guard refuses first.
  assert.match(deployment, /`--force` deletes more than functions/);
  assert.match(deployment, /deletes every\s+Firestore composite index and every field override in the default database\s+that production has and `firestore\.indexes\.json` lacks/);
  assert.match(deployment, /takes its TTL policy and its per-field index settings with it/);
  assert.ok(deployment.includes('`npm run release:guard --\n--firestore-indexes`'), 'deploy:backend runs the index guard');
  // The rendered-for echo is a proof only against a primed cache, within
  // its TTL, and activation checks what is live first.
  assert.match(deployment, /`pages:activate` does not trust `\.pages-dist\/` alone/);
  assert.match(deployment, /no other release has shipped since/);
  assert.match(deployment, /echo alone proves nothing on a cold cache/);
  assert.match(deployment, /waits up to\s+a minute for the edge to serve the activated worker/);
  assert.match(deployment, /fails if it reads the edge after they\s+expire/);
  assert.doesNotMatch(deployment, /Run it on its own whenever the two sides may have\s+drifted/);
  assert.match(deployment, /App Check token lifetime at 24 hours/);
  assert.match(deployment, /ack\s+deadline is at least the trigger's 540-second timeout/);
  assert.match(deployment, /reads those too\s+and refuses one that sets `THREEGGLE_LOCAL_MODE`/);
  assert.match(deployment, /site and the public profile renderer are coupled/i);
  assert.match(deployment, /release both together,\s+never one\s+by\s+itself/i);
  assert.match(deployment, /site-only release[\s\S]*blank/i);
  assert.match(deployment, /release:verify`?\s+fails in that state/i);
  assert.match(deployment, /retired Firebase Hosting\s+site, which only redirects/i);
  assert.doesNotMatch(deployment, /migrate-timer-claims|migrate-reading-progress-sources/i);
  assert.doesNotMatch(deployment, /7-day|old-bundle overlap|let old in-flight invocations drain/i);
  assert.doesNotMatch(deployment, /functions:config:export/i);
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

// The 66e0232 bundle's decodeTimerControls requires timerWriteVersion, and a
// device keeps that bundle after the deploy until it navigates, so deleting
// the field is gated on every device having loaded the new release.
test('the timerWriteVersion retirement waits for every device, not the deploy', async () => {
  const migrations = await readFile(migrationsUrl, 'utf8');
  const row = migrations.split('\n').find((line) => line.startsWith('| `migrate-retire-timer-write-version.ts`'));
  assert.ok(row);
  assert.match(row, /only after every device has loaded the release/);
  assert.match(row, /a deploy alone is not enough/);
  const script = await readFile(new URL('../scripts/migrations/migrate-retire-timer-write-version.ts', import.meta.url), 'utf8');
  const header = script.slice(0, script.indexOf('\nimport '));
  assert.match(header, /Run it only after every device has loaded the release/);
  assert.doesNotMatch(header, /any time/i);
  const runbook = await readFile(new URL('../docs/time-tracking-release.md', import.meta.url), 'utf8');
  assert.match(runbook, /only after every device has loaded the release that stopped reading it/);
  assert.match(runbook, /never a set that drops it/);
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

// The new client needs the new rules and indexes, so they go first and the
// site waits for the indexes; the renderer's shell needs the new bundle, so
// the functions follow the site. The index guard and the Pages check (the
// artifacts and the wrangler login) run before anything is deployed:
// stopping after pages:deploy would leave the new client live against the
// old rules.
test('the release script guards, checks the Pages artifacts and login, sets App Check, deploys rules and indexes, waits, deploys both sides, activates the edge key, then verifies', async () => {
  const scripts = (JSON.parse(await readFile(packageUrl, 'utf8')) as {scripts: Record<string, string>}).scripts;
  assert.equal(
    scripts.release,
    'npm run release:guard -- --firestore-indexes && npm run pages:check && npm run release:appcheck && npm run deploy:firestore && ' +
      'npm run release:indexes && npm run pages:deploy && npm run deploy:backend && npm run pages:activate && npm run release:verify',
  );
  assert.equal(
    scripts['deploy:firestore'],
    'npm run release:guard -- --firestore-indexes && npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --only firestore --force',
  );
  assert.equal(scripts['release:appcheck'], 'node release-appcheck.ts');
  assert.equal(scripts['pages:deploy'], 'npm run release:guard && npm run pages:check && npm run pages:assemble && npm run pages:upload');
  // The artifact check and a read that needs the operator's wrangler login
  // to reach the Pages account, before anything is deployed. A bare
  // `wrangler whoami` exits 0 when logged out, so it would not stop anything.
  // Its stdin is closed: wrangler is interactive only when stdin is a TTY,
  // and an interactive wrangler without a login opens its browser login and
  // waits instead of failing.
  assert.equal(
    scripts['pages:login'],
    'CLOUDFLARE_ACCOUNT_ID=a4fbfab9b7c5684af44072de53f22b88 npm exec --yes --package wrangler@4.127.1 -- wrangler pages project list < /dev/null',
  );
  assert.equal(scripts['pages:check'], 'npm run test:artifacts && npm run pages:login');
  // Activation, often rerun on its own, checks the login before it primes
  // for minutes, so a lapsed one cannot stop it at the upload with the
  // priming deadline running.
  assert.equal(
    scripts['pages:activate'],
    'npm run release:guard && npm run pages:login && node cloudflare/activate.ts && npm run pages:upload',
  );
  // One wrangler version and one account for every Pages step.
  const wranglers = Object.values(scripts).flatMap((script) => [...script.matchAll(/wrangler@[^\s]+/g)].map((match) => match[0]));
  assert.deepEqual([...new Set(wranglers)], ['wrangler@4.127.1']);
  const accounts = Object.values(scripts).flatMap((script) => [...script.matchAll(/CLOUDFLARE_ACCOUNT_ID=(\S+)/g)].map((match) => match[1]));
  assert.equal(accounts.length, 2);
  assert.equal(new Set(accounts).size, 1);
  // Activation re-uploads the directory pages:deploy assembled; it never reassembles.
  assert.match(scripts['pages:upload'], /^cd \.pages-dist && .*wrangler@4\.127\.1 -- wrangler pages deploy \. /);
  // `firebase deploy` asks before deploying retry-enabled event triggers
  // and before deleting a function removed from source; --force answers so
  // an unattended release cannot stop at a prompt.
  // --force also deletes the Firestore indexes and field overrides that
  // firestore.indexes.json lacks, so the guard first refuses while
  // production has any (release-check.ts, firestoreIndexDeletions).
  assert.equal(
    scripts['deploy:backend'],
    'npm run release:guard -- --firestore-indexes && npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --force',
  );
  // The functions-only deploy answers the same prompts the same way.
  const functionsScripts = (JSON.parse(await readFile(functionsPackageUrl, 'utf8')) as {scripts: Record<string, string>}).scripts;
  // Like deploy:backend, it ships the working tree, so it refuses anything
  // but the committed tree first.
  assert.equal(functionsScripts.deploy, 'npm --prefix .. run release:guard && npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --only functions --force');
  assert.equal(scripts['pages:purge'], undefined);
  // Each deploy refuses an uncommitted tree before it builds or uploads anything.
  assert.match(scripts['pages:deploy'], /^npm run release:guard && /);
  assert.match(scripts['deploy:backend'], /^npm run release:guard -- --firestore-indexes && /);
  assert.doesNotMatch(scripts['pages:deploy'], /--commit-dirty/);
  assert.equal(scripts['release:guard'], 'node release-guard.ts');
});

test('one-off migrations live under scripts/migrations, not the repository root', async () => {
  const {readdir} = await import('node:fs/promises');
  const root = await readdir(new URL('../', import.meta.url));
  const stragglers = root.filter((name) =>
    /^migrate-.*\.ts$/.test(name) && name !== 'migrate-lib.ts' || /-backfill\.ts$/.test(name));
  assert.deepEqual(stragglers, []);
});
