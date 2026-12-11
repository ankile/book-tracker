// Live check of the two Toggl API behaviours the timer queue relies on and
// the emulator stub never exercises (docs/time-tracking-release.md, "Toggl
// provider smoke checks"):
//
// 1. A stop-only PUT on a RUNNING entry stops it at the requested time and
//    keeps its description and start. Every redelivered online stop_now
//    takes this path (functions/src/timeTrackingQueue.ts).
// 2. The targeted PATCH stop of an already-completed entry answers 409 and
//    does not extend it.
//
//   node scripts/toggl-live-probe.ts <file holding a Toggl API token> [--wait]
//
// With --wait it checks every five minutes, for up to twelve hours, until
// no Toggl timer is running, then probes.
//
// It creates one disposable entry in the token's default workspace and
// deletes it again. It refuses to run while any Toggl timer is running:
// creating a running entry would stop that timer. Prints HTTP statuses and
// durations only, never the token or other entries.
import { readFile } from 'node:fs/promises';

const [tokenFile, ...options] = process.argv.slice(2);
if (tokenFile === undefined || options.some((option) => option !== '--wait')) {
  throw new Error('usage: node scripts/toggl-live-probe.ts <token file> [--wait]');
}
const wait = options.includes('--wait');
const token = (await readFile(tokenFile, 'utf8')).trim();
const auth = `Basic ${Buffer.from(`${token}:api_token`).toString('base64')}`;
const API = 'https://api.track.toggl.com/api/v9';

async function toggl(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 && text.trim().startsWith('{') ? JSON.parse(text) : text };
}
function field(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null || !(name in value)) throw new Error(`Toggl answer has no ${name}`);
  return (value as Record<string, unknown>)[name];
}
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`PROBE FAILED: ${message}`);
  console.log(`ok   ${message}`);
}

const me = await toggl('GET', '/me');
check(me.status === 200, `GET /me answers 200 (got ${me.status})`);
const workspaceId = field(me.json, 'default_workspace_id');
if (typeof workspaceId !== 'number') throw new Error('Toggl /me has no default workspace');

const running = async (): Promise<boolean> => {
  const current = await toggl('GET', '/me/time_entries/current');
  if (current.status !== 200) throw new Error(`GET current entry answered ${current.status}`);
  return current.json !== null && current.json !== 'null';
};
const giveUpAt = Date.now() + 12 * 3_600_000;
while (await running()) {
  if (!wait || Date.now() > giveUpAt) {
    throw new Error('A Toggl timer is running; the probe would stop it. Stop it and run the probe again, or pass --wait.');
  }
  console.log(`${new Date().toISOString()} a Toggl timer is running; checking again in five minutes`);
  await new Promise((resolve) => setTimeout(resolve, 300_000));
}
console.log('ok   no Toggl timer is running');

const second = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
const startedAt = second(Date.now() - 120_000);
const description = 'book-tracker live probe (safe to delete)';
const created = await toggl('POST', `/workspaces/${workspaceId}/time_entries`, {
  created_with: 'book-tracker-live-probe',
  description,
  start: startedAt,
  duration: -1,
  workspace_id: workspaceId,
});
check(created.status === 200, `POST a running entry answers 200 (got ${created.status})`);
const entryId = field(created.json, 'id');
if (typeof entryId !== 'number') throw new Error('Toggl created an entry without an id');

try {
  check(field(created.json, 'duration') === -1, 'the created entry is running');

  // 1. Stop-only PUT on the running entry, at a recorded end a minute ago.
  const end = second(Date.now() - 60_000);
  const put = await toggl('PUT', `/workspaces/${workspaceId}/time_entries/${entryId}`, { stop: end });
  check(put.status === 200, `stop-only PUT on a running entry answers 200 (got ${put.status})`);
  const expected = (Date.parse(end) - Date.parse(startedAt)) / 1000;
  check(field(put.json, 'duration') === expected, `PUT stops at the requested end (duration ${String(field(put.json, 'duration'))} s, expected ${expected} s)`);
  check(Date.parse(String(field(put.json, 'stop'))) === Date.parse(end), 'PUT records the requested stop time');
  check(Date.parse(String(field(put.json, 'start'))) === Date.parse(startedAt), 'PUT keeps the start');
  check(field(put.json, 'description') === description, 'PUT keeps the description');

  // 2. Targeted PATCH stop of the now-completed entry.
  const patch = await toggl('PATCH', `/workspaces/${workspaceId}/time_entries/${entryId}/stop`);
  check(patch.status === 409, `PATCH stop of a completed entry answers 409 (got ${patch.status})`);
  const after = await toggl('GET', `/me/time_entries/${entryId}`);
  check(after.status === 200 && field(after.json, 'duration') === expected, 'the 409 leaves the duration unchanged');
} finally {
  const deleted = await toggl('DELETE', `/workspaces/${workspaceId}/time_entries/${entryId}`);
  if (deleted.status !== 200) throw new Error(`could not delete probe entry ${entryId} (HTTP ${deleted.status}); delete it in Toggl`);
  console.log('ok   probe entry deleted');
}
console.log('PASS: Toggl stop contract holds for running and completed entries');
