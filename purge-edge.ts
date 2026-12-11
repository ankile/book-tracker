// `npm run pages:purge`: purge the book.ankile.com edge cache after a
// release so rendered profiles reference the new bundle at once instead of
// after their five-minute edge TTL. Runs inside `npm run release` between
// the backend deploy and `release:verify`; see purgeEdgeCache in
// release-check.ts. Needs CLOUDFLARE_API_TOKEN with cache-purge permission.
import {purgeEdgeCache} from './release-check.ts';

const token = process.env.CLOUDFLARE_API_TOKEN;
if (token === undefined || token === '') {
  throw new Error('CLOUDFLARE_API_TOKEN is not set; the edge cache cannot be purged');
}
await purgeEdgeCache(fetch, token);
console.log('edge cache purged');
