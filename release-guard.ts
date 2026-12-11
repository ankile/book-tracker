// `npm run release:guard`, the first step of `pages:deploy` and of
// `deploy:backend`: refuse to deploy anything but the committed tree, refuse
// a Functions dotenv file that would misdirect Threeggle in production, and
// refuse a release that could not purge the edge after deploying. See
// release-check.ts for the rules.
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {edgePurgeTokenProblems, releaseTreeProblems, threeggleEnvProblems} from './release-check.ts';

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
  ...edgePurgeTokenProblems(process.env.CLOUDFLARE_API_TOKEN),
];
if (problems.length > 0) {
  throw new Error(`release refused:\n- ${problems.join('\n- ')}`);
}
console.log(`release guard passed: clean tree at ${git('rev-parse', '--short', 'HEAD').trim()}`);
