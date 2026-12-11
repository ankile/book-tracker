// The released bundle (master 66e0232) keeps running on a device after a
// deploy until the page loads again (an installed app kept in memory runs
// it until it is relaunched), so what new code writes must pass
// that release's strict decoders. tests/released-66e0232 holds its decoders;
// the Functions runtime suite and the client timer fixture run every
// document they write through readAsReleased. This file pins the copies to
// the release and checks the shared writers directly.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  decodeTimerStartClock,
  initialQueue,
  operationAck,
  stopClockFields,
} from '../shared/timeTracking.ts';
import type { TimerIntent, TimerV2 } from '../shared/timeTracking.ts';
import { readAsReleased } from './released-66e0232/readers.ts';

// git's blob ids for the two files at 66e0232 (`git rev-parse
// 66e0232:shared/timeTracking.ts`), so the check needs no history. The
// iPhone Live Activity release (master 42b8fbe, live since 2026-12-11)
// carries the same two blobs and the same client decoders, so devices on
// either bundle read what these checks pass.
const RELEASED = {
  'timeTracking.ts': '4e1b81ec88f86d6c1e1f2e4df204c70aaab4fb0a',
  'time-tracking-api.ts': 'ad575065244a67bcfd648ce96cc469a8b3437179',
};

test('the pinned decoders are byte-identical to the released shared/ files', () => {
  for (const [name, blob] of Object.entries(RELEASED)) {
    const bytes = readFileSync(new URL(`./released-66e0232/${name}`, import.meta.url));
    const id = createHash('sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');
    assert.equal(id, blob, `${name} differs from 66e0232`);
  }
});

const intent = (action: TimerIntent['action']): TimerIntent => ({
  version: 2,
  action,
  operationId: '3f0c8f4e-6a55-4d9a-9a52-1c1f0f0b7a11',
  timerId: '8d1f2c33-0b4e-4f6f-9e7a-2a5d4c3b2a10',
  bookId: 'book',
  connection: { provider: 'threeggle', revision: 'r', serviceId: 's', accountId: 'a', projectId: 'p' },
  start: '2026-12-01T10:00:00.000Z',
  end: action === 'stop' ? '2026-12-01T10:30:00.000Z' : null,
  description: 'Reading',
  remote: null,
});
const path = (collection: string) => `users/reader/${collection}/doc`;

test('queue rows and acknowledgements with measured clocks read on a released device', () => {
  for (const action of ['start', 'stop', 'clear'] as const) {
    readAsReleased(path('timeTrackingQueue'), initialQueue(intent(action), 1));
  }
  const stop = intent('stop');
  for (const clock of [
    { clockOffset: -180_000, startClockOffset: -120_000 },
    { clockOffset: null, startClockOffset: 7_200_000 },
    { clockOffset: null, startClockOffset: null },
  ]) {
    readAsReleased(path('timerOperations'), {
      ...operationAck(stop, 1),
      intent: stop,
      ...stopClockFields(clock),
    });
  }
  // The harness itself refuses the shape the red team found: a clock on
  // the queue row.
  assert.throws(
    () => readAsReleased(path('timeTrackingQueue'), { ...initialQueue(stop, 1), clockOffset: null }),
    /queue/,
  );
});

test('a timer with its start clock beside it reads on a released device', () => {
  const start = intent('start');
  const timer: TimerV2 = {
    version: 2,
    timerId: start.timerId,
    operationId: start.operationId,
    connection: start.connection,
    state: 'local',
    start: start.start,
    claimedAt: 1,
    remote: null,
    queueId: null,
    errorCode: null,
  };
  const activeTimerClock = {
    timerId: timer.timerId,
    startClockOffset: -120_000,
    installId: '5b7f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b',
  };
  assert.deepEqual(decodeTimerStartClock(activeTimerClock, timer), activeTimerClock);
  readAsReleased(path('books'), { title: 'Book', activeTimer: timer, activeTimerClock });
  assert.throws(
    () => readAsReleased(path('books'), { activeTimer: { ...timer, startClockOffset: -120_000 } }),
    /timer/i,
  );
});
