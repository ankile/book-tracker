const {
  DEAD_EMULATOR_HOST,
  MISSING_CREDENTIALS_PATH,
  UNIT_TEST_PROJECT,
} = require("./setup.cts");

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {spawnSync}: typeof import("node:child_process") = require("node:child_process");
const {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync}: typeof import("node:fs") = require("node:fs");
const {tmpdir}: typeof import("node:os") = require("node:os");
const {join}: typeof import("node:path") = require("node:path");
const test: typeof import("node:test").test = require("node:test");
const {getApp}: typeof import("firebase-admin/app") = require("firebase-admin/app");
const {getFirestore}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");

require("../lib/functions/src");

function firestoreConnection(value: object): {
  projectId: string;
  servicePath: string;
  port: number;
  ssl: boolean;
} {
  assert.ok("projectId" in value);
  assert.ok(typeof value.projectId === "string");
  assert.ok("_settings" in value);
  assert.ok(typeof value._settings === "object" && value._settings !== null);
  const settings = value._settings;
  assert.ok("servicePath" in settings);
  assert.ok(typeof settings.servicePath === "string");
  assert.ok("port" in settings);
  assert.ok(typeof settings.port === "number");
  assert.ok("ssl" in settings);
  assert.ok(typeof settings.ssl === "boolean");
  return {
    projectId: value.projectId,
    servicePath: settings.servicePath,
    port: settings.port,
    ssl: settings.ssl,
  };
}

test("Functions unit tests are contained to a dead local emulator", async () => {
  const app = getApp();
  const db = getFirestore();
  const connection = firestoreConnection(db);

  assert.equal(process.env.GCLOUD_PROJECT, UNIT_TEST_PROJECT);
  assert.equal(process.env.GOOGLE_CLOUD_PROJECT, UNIT_TEST_PROJECT);
  assert.ok(process.env.FIREBASE_CONFIG);
  assert.deepEqual(JSON.parse(process.env.FIREBASE_CONFIG), {
    projectId: UNIT_TEST_PROJECT,
  });
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, DEAD_EMULATOR_HOST);
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, DEAD_EMULATOR_HOST);
  assert.equal(
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
    MISSING_CREDENTIALS_PATH,
  );
  assert.equal(existsSync(MISSING_CREDENTIALS_PATH), false);
  assert.equal(app.options.projectId, UNIT_TEST_PROJECT);
  assert.equal(connection.projectId, UNIT_TEST_PROJECT);
  assert.equal(connection.servicePath, "127.0.0.1");
  assert.equal(connection.port, 1);
  assert.equal(connection.ssl, false);
});

// Runs one test file under the containment setup, as `npm test` does, and
// returns its exit status and output.
function runUnderSetup(source: string): {status: number | null; output: string} {
  const directory = mkdtempSync(join(tmpdir(), "fetch-guard-"));
  try {
    const file = join(directory, "probe.test.cjs");
    writeFileSync(file, source);
    const env = {...process.env};
    // This file's own runner marks it as a test child; the probe is a run
    // of its own.
    delete env.NODE_TEST_CONTEXT;
    delete env.THREEGGLE_API_URL;
    delete env.FUNCTIONS_EMULATOR;
    const result = spawnSync(
      process.execPath,
      ["--require", join(__dirname, "setup.cts"), "--test", file],
      {cwd: join(__dirname, ".."), encoding: "utf8", env, timeout: 30_000},
    );
    return {status: result.status, output: result.stdout + result.stderr};
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}
const functionsLib = JSON.stringify(join(__dirname, "..", "lib", "functions", "src"));

test("an unmocked fetch fails its test even when the code under test swallows the refusal", () => {
  // threeggleRequest outside the emulator, with no THREEGGLE_API_URL,
  // targets production Threeggle.
  const result = runUnderSetup(`
    const test = require("node:test");
    require(${functionsLib});
    const {threeggleRequest} = require(${functionsLib} + "/threeggleTransport");
    test("forgot to mock fetch", async () => {
      try {
        await threeggleRequest("token", {client: "book-tracker", action: "context"});
      } catch {}
    });
  `);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Unmocked network fetch: https:\/\/flexible-lapwing-141\.convex\.site\/api\/time-tracking\/v1/);
});

test("a fetch mocked with t.mock.method still answers its test", () => {
  const result = runUnderSetup(`
    const assert = require("node:assert/strict");
    const test = require("node:test");
    test("mocked", async (t) => {
      t.mock.method(global, "fetch", async () => new Response("mocked"));
      assert.equal(await (await fetch("https://api.track.toggl.com/api/v9/me")).text(), "mocked");
    });
    test("the guard is back after the mock", async () => {
      await assert.rejects(fetch("https://api.track.toggl.com/api/v9/me"), /Network access is disabled/);
    });
  `);
  // The second test is still failed for its refused call: that is the guard.
  assert.match(result.output, /^ok 1 - mocked$/m, result.output);
  assert.match(result.output, /^not ok 2 - the guard is back after the mock$/m, result.output);
  assert.match(result.output, /Unmocked network fetch: https:\/\/api\.track\.toggl\.com\/api\/v9\/me/);
});

test("a fetch outside any test fails the run", () => {
  const result = runUnderSetup(`
    const test = require("node:test");
    test("passes", () => {});
    test.after(async () => {
      try {
        await fetch("https://api.track.toggl.com/api/v9/me");
      } catch {}
    });
  `);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Unmocked network fetch: https:\/\/api\.track\.toggl\.com\/api\/v9\/me/);
});

test("raw http and https request/get block non-loopback destinations including host/hostname edge cases", () => {
  const result = runUnderSetup(`
    const assert = require("node:assert/strict");
    const http = require("node:http");
    const https = require("node:https");
    const test = require("node:test");
    test("blocks external raw requests", () => {
      assert.throws(() => http.request("http://external.invalid/", {host: "127.0.0.1"}), /Network access is disabled/);
      assert.throws(() => https.request(new URL("https://external.invalid/"), {host: "localhost"}), /Network access is disabled/);
      assert.throws(() => http.request("http://127.0.0.1/", {hostname: "external.invalid"}), /Network access is disabled/);
      assert.throws(() => http.get("http://external.invalid/"), /Network access is disabled/);
      assert.throws(() => https.get("https://external.invalid/"), /Network access is disabled/);
    });
  `);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Unmocked network fetch: http:\/\/external\.invalid, https:\/\/external\.invalid, http:\/\/external\.invalid, http:\/\/external\.invalid, https:\/\/external\.invalid/);
});

test("the preload replaces a hostile environment before bundle initialization", () => {
  const childScript = `
    const assert = require("node:assert/strict");
    const {existsSync} = require("node:fs");
    assert.equal(process.env.GCLOUD_PROJECT, ${JSON.stringify(UNIT_TEST_PROJECT)});
    assert.equal(process.env.GOOGLE_CLOUD_PROJECT, ${JSON.stringify(UNIT_TEST_PROJECT)});
    assert.deepEqual(JSON.parse(process.env.FIREBASE_CONFIG), {
      projectId: ${JSON.stringify(UNIT_TEST_PROJECT)},
    });
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, ${JSON.stringify(DEAD_EMULATOR_HOST)});
    assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, ${JSON.stringify(DEAD_EMULATOR_HOST)});
    assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, ${JSON.stringify(MISSING_CREDENTIALS_PATH)});
    assert.equal(existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS), false);
    require("./lib/functions/src");
    const {getApp} = require("firebase-admin/app");
    const {getFirestore} = require("firebase-admin/firestore");
    const db = getFirestore();
    assert.equal(getApp().options.projectId, ${JSON.stringify(UNIT_TEST_PROJECT)});
    assert.equal(db.projectId, ${JSON.stringify(UNIT_TEST_PROJECT)});
    assert.equal(db._settings.servicePath, "127.0.0.1");
    assert.equal(db._settings.port, 1);
    assert.equal(db._settings.ssl, false);
  `;
  const result = spawnSync(
    process.execPath,
    ["--require", join(__dirname, "setup.cts"), "-e", childScript],
    {
      cwd: join(__dirname, ".."),
      encoding: "utf8",
      env: {
        ...process.env,
        GCLOUD_PROJECT: "book-tracker-d8f24",
        GOOGLE_CLOUD_PROJECT: "book-tracker-d8f24",
        FIREBASE_CONFIG: JSON.stringify({projectId: "book-tracker-d8f24"}),
        FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443",
        FIREBASE_AUTH_EMULATOR_HOST: "identitytoolkit.googleapis.com:443",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/production-credentials.json",
      },
      timeout: 5_000,
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null);
});

test("every Functions test self-loads the containment setup", () => {
  const testDirectory = __dirname;
  for (const name of readdirSync(testDirectory)) {
    if (!name.endsWith(".test.cts")) continue;
    const source = readFileSync(join(testDirectory, name), "utf8");
    assert.match(
      source,
      /require\("\.\/setup\.cts"\)/,
      `${name} must load setup.cts for direct single-file runs`,
    );
  }
});
