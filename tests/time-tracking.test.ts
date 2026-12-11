import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  CLOCK_TOLERANCE_MS,
  clockCorrection,
  correctedStop,
  runningElapsed,
  decodeConnection,
  decodeTimerV2,
  decodeClaimV2,
  decodeTimerIntent,
  decodeQueueV2,
  effectiveConnection,
  initialQueue,
  claimV2,
  idleV2,
  sameConnection,
  decodeTimerControls,
  timerStartBlock,
} from "../shared/timeTracking.ts";
import type {
  Connection,
  TimerIntent,
  TimerV2,
} from "../shared/timeTracking.ts";
import {
  decodeTimeTrackingRequest,
  decodeTimeTrackingResponse,
} from "../shared/time-tracking-api.ts";
import { auditTimerClaimState } from "../timer-claim-migration.ts";
const connection: Connection = {
  provider: "threeggle",
  revision: "revision-a",
  serviceId: "service-a",
  accountId: "account-a",
  projectId: "reading",
};
const intent: TimerIntent = {
  version: 2,
  operationId: randomUUID(),
  timerId: randomUUID(),
  bookId: "book",
  connection,
  action: "stop",
  start: "2026-09-13T12:00:00.000Z",
  end: "2026-09-13T13:00:00.000Z",
  description: "A private book title",
  remote: null,
};
const timer: TimerV2 = {
  version: 2,
  timerId: intent.timerId,
  operationId: randomUUID(),
  connection,
  state: "local",
  start: intent.start,
  claimedAt: Date.parse(intent.start),
  remote: null,
  queueId: null,
  errorCode: null,
};

test("explicit None and Threeggle choices override old Toggl mirrors", () => {
  assert.equal(
    effectiveConnection({ toggl: { workspaceId: 1, projectId: 2 } }).provider,
    "toggl",
  );
  assert.equal(
    effectiveConnection({
      timeTracking: { provider: "none", revision: "selected" },
      toggl: { workspaceId: 1, projectId: 2 },
    }).provider,
    "none",
  );
  assert.deepEqual(
    effectiveConnection({
      timeTracking: connection,
      toggl: { workspaceId: 1, projectId: 2 },
    }),
    connection,
  );
  assert.deepEqual(effectiveConnection({}), {
    provider: "none",
    revision: "legacy",
  });
});
test("connection revisions, account identities and project types remain distinct", () => {
  assert.equal(
    sameConnection(connection, { ...connection, revision: "new" }),
    false,
  );
  assert.equal(
    sameConnection(connection, { ...connection, accountId: "other" }),
    false,
  );
  assert.equal(
    sameConnection(connection, { ...connection, projectId: "other" }),
    false,
  );
  assert.throws(() => decodeConnection({ ...connection, projectId: 4 }));
  assert.throws(() =>
    decodeConnection({
      provider: "toggl",
      revision: "r",
      accountId: "a",
      workspaceId: 1,
      projectId: "2",
    }),
  );
  assert.throws(() =>
    decodeConnection({ ...connection, apiToken: "never in user documents" }),
  );
});
test("v2 timers and claims decode known states and reject provider-reference confusion", () => {
  assert.deepEqual(decodeTimerV2(timer), timer);
  assert.deepEqual(
    decodeClaimV2(claimV2("book", timer)),
    claimV2("book", timer),
  );
  assert.deepEqual(decodeClaimV2(idleV2("book", timer)), idleV2("book", timer));
  assert.throws(() =>
    decodeTimerV2({
      ...timer,
      state: "remote",
      remote: { provider: "toggl", entryId: 1 },
    }),
  );
  assert.throws(() =>
    decodeTimerV2({ ...timer, state: "remote", remote: null }),
  );
  assert.throws(() =>
    decodeTimerV2({
      ...timer,
      state: "stopping",
      remote: { provider: "threeggle", entryKey: "key" },
    }),
  );
  assert.throws(() => decodeTimerV2({ ...timer, entryId: "key" }));
  assert.throws(() =>
    decodeClaimV2({ version: 3, state: "idle", cleared: null }),
  );
});
test("retained queues keep original intent independently of normalized frozen requests", () => {
  const row = initialQueue(intent, Date.now(), null, null);
  row.prepared = {
    provider: "threeggle",
    request: {
      client: "book-tracker",
      action: "create_interval",
      requestId: intent.operationId,
      description: intent.description,
      projectId: connection.projectId,
      startTime: Date.parse(intent.start) - 60000,
      endTime: Date.parse(intent.end ?? "") - 60000,
    },
  };
  row.status = "terminal";
  row.errorCode = "interval_overlap";
  assert.deepEqual(decodeQueueV2(row), row);
  assert.equal(row.intent.start, intent.start);
  assert.throws(() => decodeQueueV2({ ...row, status: "garbage" }));
  assert.throws(() => decodeQueueV2({ ...row, secret: "token" }));
  assert.throws(() =>
    decodeTimerIntent({ ...intent, remote: { provider: "toggl", entryId: 5 } }),
  );
});
test("the audit reads v2 timers, checks correlation and never prints a private title", () => {
  assert.deepEqual(
    auditTimerClaimState([{ id: "book", data: { activeTimer: timer } }], {
      exists: true,
      data: claimV2("book", timer),
    }),
    [],
  );
  assert.deepEqual(
    auditTimerClaimState([{ id: "book", data: { activeTimer: null } }], {
      exists: true,
      data: idleV2("book", timer),
    }),
    [],
  );
  const findings = auditTimerClaimState(
    [{ id: "book", data: { activeTimer: timer, title: intent.description } }],
    { exists: true, data: claimV2("other", timer) },
  );
  assert.equal(findings[0].cls, "timer-lifecycle.mismatch");
  assert.equal(JSON.stringify(findings).includes(intent.description), false);
});
test("both repositories keep the same protocol module and shared fixtures", async () => {
  const source = await readFile(
    new URL("../shared/time-tracking-api.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /Version 1 wire contract/);
  const fixtures: unknown = JSON.parse(
    await readFile(
      new URL("../shared/time-tracking-fixtures.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(Array.isArray(fixtures));
  for (const fixture of fixtures) {
    assert.ok(
      typeof fixture === "object" &&
        fixture !== null &&
        "request" in fixture &&
        "response" in fixture,
    );
    assert.ok(decodeTimeTrackingRequest(fixture.request));
    assert.ok(decodeTimeTrackingResponse(fixture.response));
  }
});
test("the protocol rejects extra request fields, bad operation IDs and malformed entry responses", () => {
  assert.equal(
    decodeTimeTrackingRequest({
      client: "book-tracker",
      action: "start",
      requestId: "not-uuid",
    }),
    null,
  );
  assert.equal(
    decodeTimeTrackingRequest({
      client: "book-tracker",
      action: "context",
      token: "secret",
    }),
    null,
  );
  assert.throws(() =>
    decodeTimeTrackingResponse({
      apiVersion: 1,
      ok: true,
      result: { entry: { key: 1 } },
    }),
  );
  assert.throws(() =>
    decodeTimeTrackingResponse({
      apiVersion: 2,
      ok: false,
      error: { code: "unauthorized", message: "denied" },
    }),
  );
});

// Cross-repo contract pin. shared/time-tracking-api.ts and
// shared/time-tracking-fixtures.json are byte-identical copies of the files
// of the same names in the Threeggle repository, which pins the same two
// hashes in its own tests. A change to either file is a wire-protocol
// change: make it in both repositories in the same change, copy the file
// across byte for byte, and update the pin here and in Threeggle together.
const THREEGGLE_CONTRACT_SHA256 = {
  "shared/time-tracking-api.ts":
    "cae3809deafb4a5fbf3fff3bb72df514f2d66e0b0b31670567768505d216b176",
  "shared/time-tracking-fixtures.json":
    "c2841c430c50cdde9520744ca2b7947db4b89dee6fb62af2c8de05d80acc1f90",
} as const;

test("the time-tracking contract files match the copies pinned with Threeggle", async () => {
  const { createHash } = await import("node:crypto");
  for (const [path, pinned] of Object.entries(THREEGGLE_CONTRACT_SHA256)) {
    const actual = createHash("sha256")
      .update(await readFile(new URL(`../${path}`, import.meta.url)))
      .digest("hex");
    assert.equal(
      actual,
      pinned,
      `${path} changed (sha256 ${actual}). It is a byte-identical copy of Threeggle's ` +
        `${path}: make the same change in Threeggle, copy the file across, and update ` +
        "this pin and Threeggle's pin in the same change.",
    );
  }
});

// A row keeps the device's intent; clockOffset (server minus device clock,
// measured on delivery) is what the worker adds to the device's times.
test("queue rows decode with clock offsets, without them (older rows), and refuse a malformed one", () => {
  const measured = initialQueue(intent, Date.now(), 7_200_000, -3_600_000);
  assert.deepEqual(decodeQueueV2(measured), measured);
  assert.equal(decodeQueueV2({ ...measured, clockOffset: null }).clockOffset, null);
  assert.equal(decodeQueueV2({ ...measured, startClockOffset: null }).startClockOffset, null);
  const { clockOffset: _dropped, startClockOffset: _start, ...older } = measured;
  assert.equal(decodeQueueV2(older).clockOffset, null);
  assert.equal(decodeQueueV2(older).startClockOffset, null);
  assert.equal(decodeQueueV2({ ...older, clockOffset: 5 }).startClockOffset, null);
  for (const value of ["7200000", 1.5, Number.MAX_SAFE_INTEGER + 2, undefined]) {
    assert.throws(() => decodeQueueV2({ ...measured, clockOffset: value }), String(value));
    assert.throws(() => decodeQueueV2({ ...measured, startClockOffset: value }), String(value));
  }
});

// The rules compare a stored timer map exactly, and a client writes back
// the decoded timer: an absent offset must stay absent.
test("a timer decodes with its start clock offset, keeps it absent when absent, and refuses a malformed one", () => {
  const measured: TimerV2 = { ...timer, startClockOffset: -7_200_000 };
  assert.deepEqual(decodeTimerV2(measured), measured);
  assert.equal(Object.hasOwn(decodeTimerV2(timer), "startClockOffset"), false);
  assert.deepEqual(decodeClaimV2(claimV2("book", measured)), claimV2("book", measured));
  for (const startClockOffset of [null, "7200000", 1.5, Number.MAX_SAFE_INTEGER + 2, undefined])
    assert.throws(() => decodeTimerV2({ ...timer, startClockOffset }), String(startClockOffset));
});

test("a stop is moved onto the server's clock beyond the tolerance only, its start only for a local timer", () => {
  const behind = 2 * 3_600_000;
  const local: TimerIntent = { ...intent, action: "stop", remote: null };
  const remote: TimerIntent = { ...local, remote: { provider: "threeggle", entryKey: "k" } };
  const start = Date.parse(local.start),
    end = Date.parse(local.end ?? "");
  assert.deepEqual(correctedStop(local, behind, null), { start: start + behind, end: end + behind });
  assert.deepEqual(correctedStop(local, -behind, null), { start: start - behind, end: end - behind });
  assert.deepEqual(correctedStop(remote, behind, null), { start, end: end + behind });
  for (const small of [null, 0, CLOCK_TOLERANCE_MS, -CLOCK_TOLERANCE_MS])
    assert.deepEqual(correctedStop(remote, small, null), { start, end }, String(small));
  assert.equal(clockCorrection(CLOCK_TOLERANCE_MS + 1), CLOCK_TOLERANCE_MS + 1);
  assert.equal(clockCorrection(-CLOCK_TOLERANCE_MS - 1), -CLOCK_TOLERANCE_MS - 1);
  assert.throws(() => correctedStop({ ...local, action: "start", end: null }, behind, null));
});

test("a local timer started on one device and stopped on another corrects each end by its own clock", () => {
  const hour = 3_600_000;
  const local: TimerIntent = { ...intent, action: "stop", remote: null };
  const remote: TimerIntent = { ...local, remote: { provider: "threeggle", entryKey: "k" } };
  const start = Date.parse(local.start),
    end = Date.parse(local.end ?? "");
  // Started on a device an hour ahead, stopped on one two hours behind.
  assert.deepEqual(correctedStop(local, 2 * hour, -hour), { start: start - hour, end: end + 2 * hour });
  // A starting device within the tolerance needs no correction, whatever
  // the stopping device's clock.
  assert.deepEqual(correctedStop(local, 2 * hour, 5_000), { start, end: end + 2 * hour });
  assert.deepEqual(correctedStop(local, null, -hour), { start: start - hour, end });
  // A remote timer's start is the provider's.
  assert.deepEqual(correctedStop(remote, 2 * hour, -hour), { start, end: end + 2 * hour });
});

test("a running timer's elapsed time is read on the server's clock", () => {
  const hour = 3_600_000,
    start = Date.parse(timer.start),
    now = start + 10 * 60_000;
  // This device runs two hours behind the server.
  const remote: TimerV2 = { ...timer, state: "remote", remote: { provider: "threeggle", entryKey: "k" } };
  assert.equal(runningElapsed(remote, now - 2 * hour, 2 * hour), 10 * 60_000);
  assert.equal(runningElapsed(remote, now, null), 10 * 60_000);
  // A local timer started here, by the same clock running behind.
  const here: TimerV2 = { ...timer, start: new Date(start - 2 * hour).toISOString() };
  assert.equal(runningElapsed(here, now - 2 * hour, 2 * hour), 10 * 60_000);
  // Started on a device an hour ahead (so stamped an hour late) and read here.
  const elsewhere: TimerV2 = { ...timer, start: new Date(start + hour).toISOString(), startClockOffset: -hour };
  assert.equal(runningElapsed(elsewhere, now - 2 * hour, 2 * hour), 10 * 60_000);
});

test("timer controls hold only the Threeggle kill switch; a stored timerWriteVersion is ignored", () => {
  // A missing document leaves Threeggle off, nothing else.
  assert.deepEqual(decodeTimerControls(undefined), { threeggleEnabled: false });
  for (const threeggleEnabled of [true, false]) {
    assert.deepEqual(decodeTimerControls({ threeggleEnabled }), { threeggleEnabled });
    // Production still stores the retired writer switch, at 2; any value of
    // it, the v1 one included, decodes to the same controls.
    for (const timerWriteVersion of [1, 2, null])
      assert.deepEqual(
        decodeTimerControls({ threeggleEnabled, timerWriteVersion }),
        { threeggleEnabled },
      );
  }
  for (const bad of [null, {}, { timerWriteVersion: 2 }, { threeggleEnabled: "true" }, { threeggleEnabled: true, other: 1 }])
    assert.throws(() => decodeTimerControls(bad), /Invalid timer controls/, JSON.stringify(bad));
});

test("only a Threeggle start waits on the controls or the kill switch", () => {
  const on = decodeTimerControls({ threeggleEnabled: true, timerWriteVersion: 1 });
  const off = decodeTimerControls(undefined);
  for (const provider of ["none", "toggl"] as const)
    for (const controls of [null, on, off])
      assert.equal(timerStartBlock(provider, controls), null, `${provider} ${JSON.stringify(controls)}`);
  assert.equal(timerStartBlock("threeggle", null), "loading");
  assert.equal(timerStartBlock("threeggle", off), "disabled");
  assert.equal(timerStartBlock("threeggle", on), null);
});
