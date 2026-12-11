import test from 'node:test';
import assert from 'node:assert/strict';
import { auditTogglV1 } from '../toggl-v1-retirement.ts';

const v2Timer = { version: 2, state: 'remote' };

test('only v2 timers, v2 lifecycles and resolved or finished legacy rows are safe', () => {
  const result = auditTogglV1(
    [
      { path: 'users/a/books/1', data: { activeTimer: null } },
      { path: 'users/a/books/2', data: { activeTimer: v2Timer } },
      { path: 'users/a/books/3', data: {} },
    ],
    [{ path: 'users/a/timerLifecycle/current', data: { version: 2, state: 'idle' } }],
    [
      { path: 'users/a/togglQueue/q1', data: { type: 'create', status: 'synced' } },
      { path: 'users/a/togglQueue/q2', data: { type: 'stop', status: 'acknowledged' } },
      { path: 'users/a/togglQueue/q3', data: { type: 'create', status: 'error', legacyResolution: {} } },
    ],
  );
  assert.deepEqual(result, { findings: [], safe: true });
});

test('any v1 timer, active v1 lifecycle or unresolved legacy row blocks retirement', () => {
  for (const [books, lifecycles, rows] of [
    [[{ path: 'users/a/books/1', data: { activeTimer: { entryId: 7, start: 's' } } }], [], []],
    [[{ path: 'users/a/books/1', data: { activeTimer: { state: 'stopping', entryId: 7, start: 's', queueId: 'q' } } }], [], []],
    [[], [{ path: 'users/a/timerLifecycle/current', data: { version: 1, state: 'remote' } }], []],
    [[], [], [{ path: 'users/a/togglQueue/q', data: { type: 'create', status: 'pending' } }]],
    [[], [], [{ path: 'users/a/togglQueue/q', data: { type: 'stop', status: 'outcome-unknown' } }]],
  ] as const) {
    const result = auditTogglV1([...books], [...lifecycles], [...rows]);
    assert.equal(result.safe, false, JSON.stringify(result.findings));
    assert.equal(result.findings.length, 1);
  }
});

test('an idle v1 lifecycle is reported as exposure without blocking', () => {
  const result = auditTogglV1(
    [],
    [{ path: 'users/b/timerLifecycle/current', data: { version: 1, state: 'idle', cleared: null } }],
    [],
  );
  assert.equal(result.safe, true);
  assert.deepEqual(result.findings.map((f) => f.cls), ['v1.lifecycle-idle']);
});
