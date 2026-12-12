// `npm run release:guard`, the first step of `npm run release`,
// `deploy:firestore`, `pages:deploy`, `deploy:backend` and
// `pages:activate`: refuse to deploy anything but the committed tree, and
// refuse a Functions dotenv file that would misdirect Threeggle in
// production. With --firestore-indexes (`npm run release`, so a drifted
// index, a missing CLI login or a network failure stops the release before
// anything is deployed; deploy:firestore and deploy:backend, whose
// `firebase deploy --force` deletes what the file lacks) it also reads
// production's Firestore indexes and field overrides with the pinned CLI
// and refuses while production holds any that firestore.indexes.json
// lacks. See release-check.ts for the rules.
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {firestoreIndexDeletions, releaseTreeProblems, threeggleEnvProblems, type IndexesSpec} from './release-check.ts';

const flags = process.argv.slice(2);
const checkIndexes = flags.includes('--firestore-indexes');
const unknown = flags.filter((flag) => flag !== '--firestore-indexes');
if (unknown.length > 0) throw new Error(`release guard: unknown arguments ${unknown.join(' ')}`);

const root = new URL('./', import.meta.url);
const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'});

// The dotenv files `firebase deploy` loads into Functions: .env and
// .env.<project id or alias>. They are gitignored, so the clean-tree check
// cannot see them; read what this checkout would upload.
const firebaseRc = JSON.parse(await readFile(new URL('.firebaserc', root), 'utf8')) as {projects: Record<string, string>};
const envNames = [
  'functions/.env',
  ...new Set(Object.entries(firebaseRc.projects).flat().map((name) => `functions/.env.${name}`)),
];
const envProblems: string[] = [];
for (const name of envNames) {
  const url = new URL(name, root);
  envProblems.push(...threeggleEnvProblems(existsSync(url) ? await readFile(url, 'utf8') : null, name));
}

const problems = [
  ...releaseTreeProblems(git('status', '--porcelain=v1', '--untracked-files=all')),
  ...envProblems,
];

if (checkIndexes) {
  // The same CLI and the same (default) database `firebase deploy` uses.
  // The read is the operator's Firebase CLI login, read-only.
  const {OPERATOR_ACCOUNT, PROJECT_ID} = await import('./migrate-lib.ts');
  const listed = JSON.parse(execFileSync('npm', [
    'exec', '--yes', '--package', 'firebase-tools@15.24.0', '--',
    'firebase', 'firestore:indexes', '--project', PROJECT_ID, '--account', OPERATOR_ACCOUNT, '--json',
  ], {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})) as {status: string; result: IndexesSpec};
  if (listed.status !== 'success') throw new Error(`firebase firestore:indexes answered status ${listed.status}`);
  const file = JSON.parse(await readFile(new URL('firestore.indexes.json', root), 'utf8')) as IndexesSpec;
  problems.push(...firestoreIndexDeletions(listed.result, file));
}
if (problems.length > 0) {
  throw new Error(`release refused:\n- ${problems.join('\n- ')}`);
}
console.log(
  `release guard passed: clean tree at ${git('rev-parse', '--short', 'HEAD').trim()}` +
    (checkIndexes ? '; production has no Firestore index or field override that firestore.indexes.json lacks' : ''),
);
