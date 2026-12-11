// `npm run release:guard`, the first step of `pages:deploy` and of
// `deploy:backend`: refuse to deploy anything but the committed tree, and
// refuse a backend deploy whose Functions environment lacks the Threeggle
// endpoint. See release-check.ts for both rules.
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {releaseTreeProblems, threeggleEnvProblems} from './release-check.ts';

const root = new URL('./', import.meta.url);
const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'});

const firebaseRc = JSON.parse(await readFile(new URL('.firebaserc', root), 'utf8')) as {projects: {default: string}};
const envName = `functions/.env.${firebaseRc.projects.default}`;
const tracked = git('ls-files', '--', envName).trim() === envName;
const envSource = tracked ? await readFile(new URL(envName, root), 'utf8') : null;

const problems = [
  ...releaseTreeProblems(git('status', '--porcelain=v1', '--untracked-files=all')),
  ...(tracked ? threeggleEnvProblems(envSource, envName) : [`${envName} is not committed; the backend deploy needs THREEGGLE_API_URL from it`]),
];
if (problems.length > 0) {
  throw new Error(`release refused:\n- ${problems.join('\n- ')}`);
}
console.log(`release guard passed: clean tree at ${git('rev-parse', '--short', 'HEAD').trim()}, ${envName} names the Threeggle endpoint`);
