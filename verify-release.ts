// `npm run release:verify`: confirm the live profile renderer, the edge's
// copy of a profile and the live site were all released from this commit
// and agree on the app bundle, that the edge reads through this commit's
// release key, and that the time-tracking queue's Pub/Sub delivery outlasts
// its trigger. See release-check.ts and release-gcp.ts for what is checked
// and why.
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {finalRelease} from './cloudflare/release-key.ts';
import {verifyRelease} from './release-check.ts';
import {syncQueueAckDeadlineProblems} from './release-gcp.ts';
import {mintOperatorToken} from './migrate-lib.ts';

const root = new URL('./', import.meta.url);
const shell = await readFile(new URL('functions/assets/profile-shell.html', root), 'utf8');
const release = finalRelease(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim());
const problems = [
  ...await verifyRelease(fetch, shell, release),
  ...await syncQueueAckDeadlineProblems(fetch, mintOperatorToken()),
];
if (problems.length > 0) {
  throw new Error(`release is inconsistent:\n- ${problems.join('\n- ')}`);
}
console.log(
  'release verified: the renderer, the edge, the site and HEAD reference the same bundle, ' +
    `the edge reads through and was rendered for release ${release}, and the time-tracking queue's ack deadline covers its timeout`,
);
