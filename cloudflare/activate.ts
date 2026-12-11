// `npm run pages:activate`, after `deploy:backend` in `npm run release`:
// switch the assembled worker from HEAD's staged release key to its final
// key and nothing else, so the following upload changes only _worker.js
// (release-key.ts explains the two keys). The directory must be the one
// `pages:deploy` assembled from HEAD: re-assembling here would crawl the
// site this release just deployed and drop the previous release's bundle
// files that open tabs and cached profiles still reference.
import {execFileSync} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {finalRelease, releaseOf, stagedRelease, withRelease} from './release-key.ts';

const root = new URL('../', import.meta.url);
const workerFile = new URL('.pages-dist/_worker.js', root);
const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();

const worker = await readFile(workerFile, 'utf8');
const assembled = releaseOf(worker);
if (assembled !== stagedRelease(head)) {
  throw new Error(
    `.pages-dist/_worker.js carries release ${assembled}, not HEAD's staged ${stagedRelease(head)}; ` +
      'run `npm run release` from this commit',
  );
}
await writeFile(workerFile, withRelease(worker, finalRelease(head)));
console.log(`worker release ${assembled} -> ${finalRelease(head)}`);
