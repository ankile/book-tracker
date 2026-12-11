// `npm run pages:purge`: purge the book.ankile.com edge cache after a
// release so rendered profiles reference the new bundle at once instead of
// after their five-minute edge TTL. Runs inside `npm run release` between
// the backend deploy and `release:verify`; see purgeEdgeCache in
// release-check.ts. Needs CLOUDFLARE_API_TOKEN with cache-purge permission;
// release-guard.ts checks it is set before either deploy.
import {edgePurgeTokenProblems, purgeEdgeCache} from './release-check.ts';

const token = process.env.CLOUDFLARE_API_TOKEN;
const problems = edgePurgeTokenProblems(token);
if (token === undefined || problems.length > 0) {
  throw new Error(problems.join('; '));
}
await purgeEdgeCache(fetch, token);
console.log('edge cache purged');
