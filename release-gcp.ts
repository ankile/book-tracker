// Google Cloud settings a release owns but `firebase deploy` does not
// manage, kept as code here so no release needs a console visit:
//
// - ensureAppCheckTokenTtl(): the web app's reCAPTCHA Enterprise App Check
//   token lifetime (`npm run release:appcheck`, a step of `npm run
//   release`). A 24 h token means one reCAPTCHA run a day for a daily
//   reader instead of one an hour; a copied token is still useless without
//   the reader's Auth session, which Rules and every callable require.
// - syncQueueAckDeadlineProblems(): the Eventarc Pub/Sub subscription that
//   delivers to the time-tracking queue trigger must give a delivery at
//   least the function's timeout to finish (`npm run release:verify`).
//
// Both take the fetch implementation and an OAuth access token (the
// operator's Google Cloud CLI login, mintOperatorToken in migrate-lib.ts) so
// the decisions are unit-tested without production.
import {PROJECT_ID} from './migrate-lib.ts';

export const PROJECT_NUMBER = '440931185227';
// The web app's id, as in the client's Firebase config (src/lib/firebase/index.ts).
export const WEB_APP_ID = '1:440931185227:web:950c6941a7471876e8d3ce';
export const APP_CHECK_TOKEN_TTL = '86400s';

export const APP_CHECK_CONFIG_URL =
  `https://firebaseappcheck.googleapis.com/v1/projects/${PROJECT_NUMBER}/apps/${WEB_APP_ID}/recaptchaEnterpriseConfig`;

function headers(token: string): Record<string, string> {
  // User credentials bill API calls to a quota project.
  return {Authorization: `Bearer ${token}`, 'x-goog-user-project': PROJECT_ID, 'Content-Type': 'application/json'};
}

async function json(response: Response, what: string): Promise<Record<string, unknown>> {
  const body = await response.text();
  if (response.status !== 200) throw new Error(`${what} answered ${response.status}: ${body.slice(0, 500)}`);
  return JSON.parse(body) as Record<string, unknown>;
}

// Reads the config and PATCHes only tokenTtl, only when it differs.
// Returns what it did, for the release log.
export async function ensureAppCheckTokenTtl(
  fetchImpl: typeof fetch,
  token: string,
  ttl: string = APP_CHECK_TOKEN_TTL,
): Promise<string> {
  const current = await json(await fetchImpl(APP_CHECK_CONFIG_URL, {headers: headers(token)}), 'App Check config read');
  // An unset field is the API's default (one hour), never the target.
  const before = typeof current.tokenTtl === 'string' ? current.tokenTtl : '(unset)';
  if (before === ttl) return `App Check token TTL already ${ttl}`;
  const updated = await json(await fetchImpl(`${APP_CHECK_CONFIG_URL}?updateMask=tokenTtl`, {
    method: 'PATCH',
    headers: headers(token),
    body: JSON.stringify({tokenTtl: ttl}),
  }), 'App Check config update');
  if (updated.tokenTtl !== ttl) {
    throw new Error(`App Check config update answered tokenTtl ${String(updated.tokenTtl)}, not ${ttl}`);
  }
  return `App Check token TTL updated from ${before} to ${ttl}`;
}

// The queue trigger's timeout (timeoutSeconds of timetracking.syncqueue in
// functions/src/timeTracking.ts).
// It waits out an active lease before acknowledging; a shorter ack
// deadline makes Pub/Sub redeliver while that first delivery still waits.
export const SYNC_QUEUE_TIMEOUT_SECONDS = 540;
// The Cloud Run service the subscription pushes to: Eventarc's subscription
// name is generated, its push endpoint is the service's URL.
export const SYNC_QUEUE_SERVICE = 'timetracking-syncqueue';

interface Subscription {
  name: string;
  ackDeadlineSeconds?: number;
  pushConfig?: {pushEndpoint?: string};
}

export async function syncQueueAckDeadlineProblems(fetchImpl: typeof fetch, token: string): Promise<string[]> {
  const subscriptions: Subscription[] = [];
  let pageToken = '';
  do {
    const url = new URL(`https://pubsub.googleapis.com/v1/projects/${PROJECT_ID}/subscriptions`);
    url.searchParams.set('pageSize', '100');
    if (pageToken !== '') url.searchParams.set('pageToken', pageToken);
    const page = await json(await fetchImpl(url, {headers: headers(token)}), 'Pub/Sub subscription list');
    subscriptions.push(...(page.subscriptions as Subscription[] | undefined ?? []));
    pageToken = typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
  } while (pageToken !== '');

  const matching = subscriptions.filter((subscription) => {
    const endpoint = subscription.pushConfig?.pushEndpoint;
    return endpoint !== undefined && new URL(endpoint).hostname.startsWith(`${SYNC_QUEUE_SERVICE}-`);
  });
  if (matching.length !== 1) {
    return [`expected one Pub/Sub subscription pushing to ${SYNC_QUEUE_SERVICE}, found ${matching.length}` +
      (matching.length === 0 ? '' : `: ${matching.map((subscription) => subscription.name).join(', ')}`)];
  }
  const [subscription] = matching;
  const deadline = subscription.ackDeadlineSeconds;
  if (deadline === undefined) return [`${subscription.name} reports no ackDeadlineSeconds`];
  return deadline >= SYNC_QUEUE_TIMEOUT_SECONDS ? [] : [
    `${subscription.name} has ackDeadlineSeconds ${deadline}, below the ${SYNC_QUEUE_TIMEOUT_SECONDS} s timeout of ${SYNC_QUEUE_SERVICE}; ` +
      'Pub/Sub would redeliver while the trigger still waits on a lease',
  ];
}
