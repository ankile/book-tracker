// `npm run pages:activate`, after `deploy:backend` in `npm run release`:
// switch the assembled worker from HEAD's staged release key to its final
// key and nothing else, so the following upload changes only _worker.js
// (release-key.ts explains the two keys). The directory must be the one
// `pages:deploy` assembled from HEAD: re-assembling here would crawl the
// site this release just deployed and drop the previous release's bundle
// files that open tabs and cached profiles still reference.
//
// The local directory alone does not show what is live. Before switching,
// the live edge must still serve this release's staged worker: another
// release shipped since `pages:deploy` would otherwise be replaced by this
// one's worker. The same reads, two per path, prime staged-key entries in
// the edge cache (primeForActivation in release-check.ts: when an entry
// another reader cached minutes earlier would expire too soon, it waits
// until every entry it read has expired and primes again), and
// the time they last until is written to .release-priming.json for `npm
// run release:verify`, which proves the edge cache keeps releases apart
// only while those entries live. The file sits outside .pages-dist/, which
// the upload publishes.
//
// The worker file may already carry HEAD's final key: a previous run
// switched it and then its upload failed. While the live edge still serves
// the staged worker, that run is finished the same way.
import {execFileSync} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {PRIMING_FILE, primeForActivation, type Priming} from '../release-check.ts';
import {finalRelease, releaseOf, stagedRelease, withRelease} from './release-key.ts';

const root = new URL('../', import.meta.url);
const workerFile = new URL('.pages-dist/_worker.js', root);
const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();

const worker = await readFile(workerFile, 'utf8');
const assembled = releaseOf(worker);
if (assembled !== stagedRelease(head) && assembled !== finalRelease(head)) {
  throw new Error(
    `.pages-dist/_worker.js carries release ${assembled}, neither HEAD's staged ${stagedRelease(head)} ` +
      `nor its final ${finalRelease(head)}; run \`npm run release\` from this commit`,
  );
}

const primed = await primeForActivation(fetch, stagedRelease(head));
if (primed.problems.length > 0 || primed.profilePath === null) {
  throw new Error(`activation refused:\n- ${primed.problems.join('\n- ')}`);
}
const priming: Priming = {release: finalRelease(head), profilePath: primed.profilePath, primedUntil: primed.primedUntil};
await writeFile(new URL(PRIMING_FILE, root), `${JSON.stringify(priming, null, 2)}\n`);
await writeFile(workerFile, withRelease(worker, finalRelease(head)));
console.log(
  `live edge serves ${stagedRelease(head)}; primed /sitemap.xml and ${primed.profilePath} under it until ` +
    `${new Date(primed.primedUntil).toISOString()} (run \`npm run release:verify\` before then)\n` +
    `worker release ${assembled} -> ${finalRelease(head)}`,
);
