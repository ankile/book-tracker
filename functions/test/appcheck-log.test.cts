require("./setup.cts");

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const test: typeof import("node:test").test = require("node:test");
const {logger}: typeof import("firebase-functions") = require("firebase-functions");

const deployed = require("../lib/functions/src");

// SEC-014's monitor phase ended when enforcement landed (2026-08-30):
// enforceAppCheck refuses an unattested call before the handler runs, so a
// per-invocation `appcheck.monitor` line could only ever say "present" and
// was pure log volume. Enforcement itself is pinned in
// tests/appcheck-client.test.ts.

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code;
}

test("callables no longer log an appcheck.monitor line per invocation", async (t) => {
  const lines: unknown[][] = [];
  for (const level of ["debug", "info", "log", "warn"] as const) {
    t.mock.method(logger, level, (...args: unknown[]) => lines.push(args));
  }
  const app = {appId: "1:440931185227:web:app"};
  await assert.rejects(
    deployed.telemetry.reportissue.run({}, {auth: undefined, app}),
    (error) => hasCode(error, "unauthenticated"),
  );
  await assert.rejects(
    deployed.booksapi.lookupisbn.run({isbn: "9780000000002"}, {auth: undefined, app}),
    (error) => hasCode(error, "unauthenticated"),
  );
  await assert.rejects(
    deployed.timetracking.connect.run({provider: "none", expectedRevision: "legacy"}, {auth: undefined, app}),
    (error) => hasCode(error, "unauthenticated"),
  );
  await assert.rejects(
    deployed.admin.overview.run({}, {auth: undefined, app}),
    (error) => hasCode(error, "not-found"),
  );
  assert.deepEqual(lines.filter(([event]) => event === "appcheck.monitor"), []);
});
