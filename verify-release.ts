// `npm run release:verify`: confirm the live profile renderer, the edge's
// copy of a profile and the live site were all released from this commit
// and agree on the app bundle, that the edge reads through this commit's
// release key, and that the time-tracking queue's Pub/Sub delivery outlasts
// its trigger. See release-check.ts and release-gcp.ts for what is checked
// and why. The edge-cache proof needs the staged entries `pages:activate`
// primed, so this must run within five minutes of activation, as `npm run
// release` runs it.
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {finalRelease} from './cloudflare/release-key.ts';
import {PRIMING_FILE, verifyRelease, type Priming} from './release-check.ts';
import {syncQueueAckDeadlineProblems} from './release-gcp.ts';
import {mintOperatorToken} from './migrate-lib.ts';

const root = new URL('./', import.meta.url);
const shell = await readFile(new URL('functions/assets/profile-shell.html', root), 'utf8');
const release = finalRelease(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim());
const primingFile = new URL(PRIMING_FILE, root);
if (!existsSync(primingFile)) {
  throw new Error(`${PRIMING_FILE} is missing: \`npm run pages:activate\` records what it primed there; run \`npm run release\` from this commit`);
}
const priming = JSON.parse(await readFile(primingFile, 'utf8')) as Priming;
const problems = [
  ...await verifyRelease(fetch, shell, release, priming),
  ...await syncQueueAckDeadlineProblems(fetch, mintOperatorToken()),
];
if (problems.length > 0) {
  throw new Error(`release is inconsistent:\n- ${problems.join('\n- ')}`);
}
console.log(
  'release verified: the renderer, the edge, the site and HEAD reference the same bundle, ' +
    `the edge reads through and was rendered for release ${release} while staged entries primed for ${priming.profilePath} ` +
    'and /sitemap.xml were still cached, and the time-tracking queue\'s ack deadline covers its timeout',
);
