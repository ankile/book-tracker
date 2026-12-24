import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {
  APP_CHECK_CONFIG_URL,
  APP_CHECK_TOKEN_TTL,
  PROJECT_NUMBER,
  SYNC_QUEUE_SERVICE,
  SYNC_QUEUE_TIMEOUT_SECONDS,
  WEB_APP_ID,
  ensureAppCheckTokenTtl,
  syncQueueAckDeadlineProblems,
} from '../release-gcp.ts';

type Call = {method: string; url: string; headers: Headers; body: string | undefined};

// A fake Google API: each request takes the next scripted reply.
function scripted(...replies: Array<{status?: number; body: unknown}>): typeof fetch & {calls: Call[]} {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : String(init.body),
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`unexpected request ${String(input)}`);
    return new Response(JSON.stringify(reply.body), {status: reply.status ?? 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch & {calls: Call[]};
  impl.calls = calls;
  return impl;
}

const CONFIG_NAME = `projects/${PROJECT_NUMBER}/apps/${WEB_APP_ID}/recaptchaEnterpriseConfig`;

test('the App Check config names the client\'s web app and a 24 h token', async () => {
  const client = await readFile('src/lib/firebase/index.ts', 'utf8');
  assert.equal(/appId: "([^"]+)"/.exec(client)?.[1], WEB_APP_ID);
  assert.equal(/messagingSenderId: "([^"]+)"/.exec(client)?.[1], PROJECT_NUMBER);
  assert.equal(APP_CHECK_TOKEN_TTL, '86400s');
  assert.equal(
    APP_CHECK_CONFIG_URL,
    'https://firebaseappcheck.googleapis.com/v1/projects/440931185227/apps/1:440931185227:web:950c6941a7471876e8d3ce/recaptchaEnterpriseConfig',
  );
});

test('a matching App Check TTL is left alone: one read, no write', async () => {
  const api = scripted({body: {name: CONFIG_NAME, tokenTtl: '86400s', siteKey: 'k'}});
  assert.equal(await ensureAppCheckTokenTtl(api, 'tok'), 'App Check token TTL already 86400s');
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].method, 'GET');
  assert.equal(api.calls[0].url, APP_CHECK_CONFIG_URL);
  assert.equal(api.calls[0].headers.get('authorization'), 'Bearer tok');
  assert.equal(api.calls[0].headers.get('x-goog-user-project'), 'book-tracker-d8f24');
});

test('a different or unset App Check TTL is patched, and only that field', async () => {
  for (const [current, before] of [[{tokenTtl: '3600s'}, '3600s'], [{}, '(unset)']] as const) {
    const api = scripted(
      {body: {name: CONFIG_NAME, siteKey: 'k', ...current}},
      {body: {name: CONFIG_NAME, siteKey: 'k', tokenTtl: '86400s'}},
    );
    assert.equal(await ensureAppCheckTokenTtl(api, 'tok'), `App Check token TTL updated from ${before} to 86400s`);
    assert.equal(api.calls.length, 2);
    const patch = api.calls[1];
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.url, `${APP_CHECK_CONFIG_URL}?updateMask=tokenTtl`);
    assert.deepEqual(JSON.parse(patch.body ?? ''), {tokenTtl: '86400s'});
    assert.equal(patch.headers.get('authorization'), 'Bearer tok');
    assert.equal(patch.headers.get('content-type'), 'application/json');
  }
});

test('an App Check read or write that fails, or a write that does not stick, stops the release', async () => {
  await assert.rejects(
    ensureAppCheckTokenTtl(scripted({status: 403, body: {error: {message: 'denied'}}}), 'tok'),
    /App Check config read answered 403[\s\S]*denied/,
  );
  await assert.rejects(
    ensureAppCheckTokenTtl(scripted({body: {tokenTtl: '3600s'}}, {status: 400, body: {error: {message: 'bad mask'}}}), 'tok'),
    /App Check config update answered 400[\s\S]*bad mask/,
  );
  await assert.rejects(
    ensureAppCheckTokenTtl(scripted({body: {tokenTtl: '3600s'}}, {body: {tokenTtl: '3600s'}}), 'tok'),
    /answered tokenTtl 3600s, not 86400s/,
  );
});

function subscription(name: string, service: string, ackDeadlineSeconds?: number) {
  return {
    name: `projects/book-tracker-d8f24/subscriptions/${name}`,
    ...(ackDeadlineSeconds === undefined ? {} : {ackDeadlineSeconds}),
    pushConfig: {pushEndpoint: `https://${service}-juiumzbyrq-ew.a.run.app?__GCP_CloudEventsMode=CE_PUBSUB_BINDING`},
  };
}

const OTHERS = [
  subscription('eventarc-eur3-toggl-syncqueue-1-sub-1', 'toggl-syncqueue', 10),
  subscription('eventarc-eur3-deletebookupdates-1-sub-1', 'deletebookupdates', 10),
];

test('the queue trigger\'s timeout is the one release-gcp.ts checks against', async () => {
  const source = await readFile('functions/src/timeTrackingSyncQueue.ts', 'utf8');
  const start = source.indexOf('exports.syncqueue = onDocumentWritten(');
  assert.notEqual(start, -1);
  const options = source.slice(start, source.indexOf('async (event)', start));
  assert.equal(/timeoutSeconds: (\d+)/.exec(options)?.[1], String(SYNC_QUEUE_TIMEOUT_SECONDS));
  assert.equal(SYNC_QUEUE_SERVICE, 'timetracking-syncqueue');
});

test('the queue subscription passes with an ack deadline at least the trigger timeout, across pages', async () => {
  for (const deadline of [540, 600]) {
    const api = scripted(
      {body: {subscriptions: OTHERS, nextPageToken: 'page-2'}},
      {body: {subscriptions: [subscription('eventarc-eur3-timetracking-syncqueue-1-sub-1', 'timetracking-syncqueue', deadline)]}},
    );
    assert.deepEqual(await syncQueueAckDeadlineProblems(api, 'tok'), []);
    assert.deepEqual(api.calls.map((call) => call.url), [
      'https://pubsub.googleapis.com/v1/projects/book-tracker-d8f24/subscriptions?pageSize=100',
      'https://pubsub.googleapis.com/v1/projects/book-tracker-d8f24/subscriptions?pageSize=100&pageToken=page-2',
    ]);
    assert.equal(api.calls[0].headers.get('authorization'), 'Bearer tok');
  }
});

test('a short, missing or ambiguous queue subscription is reported', async () => {
  const short = await syncQueueAckDeadlineProblems(scripted({body: {subscriptions: [
    ...OTHERS, subscription('q', 'timetracking-syncqueue', 539),
  ]}}), 'tok');
  assert.equal(short.length, 1);
  assert.match(short[0], /subscriptions\/q has ackDeadlineSeconds 539, below the 540 s timeout of timetracking-syncqueue/);

  // toggl-syncqueue merely contains "syncqueue": it is not the queue.
  assert.deepEqual(
    await syncQueueAckDeadlineProblems(scripted({body: {subscriptions: OTHERS}}), 'tok'),
    ['expected one Pub/Sub subscription pushing to timetracking-syncqueue, found 0'],
  );
  assert.deepEqual(await syncQueueAckDeadlineProblems(scripted({body: {}}), 'tok'), [
    'expected one Pub/Sub subscription pushing to timetracking-syncqueue, found 0',
  ]);
  const two = await syncQueueAckDeadlineProblems(scripted({body: {subscriptions: [
    subscription('a', 'timetracking-syncqueue', 600), subscription('b', 'timetracking-syncqueue', 600),
  ]}}), 'tok');
  assert.match(two[0], /found 2: .*subscriptions\/a, .*subscriptions\/b/);
  assert.deepEqual(
    await syncQueueAckDeadlineProblems(scripted({body: {subscriptions: [subscription('c', 'timetracking-syncqueue')]}}), 'tok'),
    ['projects/book-tracker-d8f24/subscriptions/c reports no ackDeadlineSeconds'],
  );
  await assert.rejects(
    syncQueueAckDeadlineProblems(scripted({status: 403, body: {error: {message: 'denied'}}}), 'tok'),
    /Pub\/Sub subscription list answered 403/,
  );
});
