// `npm run release:appcheck`, a step of `npm run release`: set the web
// app's App Check token TTL to the value in release-gcp.ts if it differs.
// Idempotent; prints what it did.
import {ensureAppCheckTokenTtl} from './release-gcp.ts';
import {mintOperatorToken} from './migrate-lib.ts';

console.log(await ensureAppCheckTokenTtl(fetch, mintOperatorToken()));
