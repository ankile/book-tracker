const {join}: typeof import("node:path") = require("node:path");
const http: typeof import("node:http") = require("node:http");
const https: typeof import("node:https") = require("node:https");

const UNIT_TEST_PROJECT = "demo-book-tracker-test";
const DEAD_EMULATOR_HOST = "127.0.0.1:1";
// setup.cts is a regular file, so no credential can exist beneath it.
const MISSING_CREDENTIALS_PATH = join(__filename, "credentials.json");

// Load this file before any Admin SDK import. A missed Firestore/Auth mock
// must fail against a closed loopback port, never discover live credentials
// or resolve a production project endpoint.
process.env.GCLOUD_PROJECT = UNIT_TEST_PROJECT;
process.env.GOOGLE_CLOUD_PROJECT = UNIT_TEST_PROJECT;
process.env.FIREBASE_CONFIG = JSON.stringify({projectId: UNIT_TEST_PROJECT});
process.env.FIRESTORE_EMULATOR_HOST = DEAD_EMULATOR_HOST;
process.env.FIREBASE_AUTH_EMULATOR_HOST = DEAD_EMULATOR_HOST;
process.env.GOOGLE_APPLICATION_CREDENTIALS = MISSING_CREDENTIALS_PATH;

// No Functions unit test may reach the network: a forgotten mock would send
// a real request to production Threeggle (threeggleEndpoint() defaults to it
// outside the emulator) or Toggl. The request is refused, and because code
// under test may catch that refusal (the timer queue turns a failed send
// into a pending retry), every refused call also fails the test that made
// it, and a call made outside any test fails the run. A test that mocks
// fetch with t.mock.method(global, "fetch", ...) replaces this guard for
// its own duration only.
const unmockedFetches: string[] = [];
(globalThis as {__functionsNetworkDisabled?: boolean}).__functionsNetworkDisabled = true;

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
}

function requestHost(input: unknown): string | null {
  if (typeof input === "string") {
    try { return new URL(input).hostname; } catch { return null; }
  }
  if (input instanceof URL) return input.hostname;
  if (typeof input === "object" && input !== null) {
    const opts = input as {hostname?: string; host?: string};
    const raw = opts.hostname ?? opts.host ?? null;
    return raw === null ? null : raw.replace(/:\d+$/, "");
  }
  return null;
}

function stripPort(raw: string): string {
  // Preserve bracketed IPv6 literals while stripping a trailing :port.
  return raw.startsWith("[") ? raw.replace(/\]:\d+$/, "]") : raw.replace(/:\d+$/, "");
}

function effectiveRequestHost(args: unknown[]): string | null {
  const first = args[0];
  if (typeof first === "string" || first instanceof URL) {
    const urlHost = requestHost(first);
    const second = args[1];
    if (typeof second === "object" && second !== null && !(second instanceof URL)) {
      const override = (second as {hostname?: unknown}).hostname;
      if (typeof override === "string" && override.length > 0) return stripPort(override);
    }
    return urlHost;
  }
  return requestHost(first);
}

// Also guard raw node:http and node:https (request and get) against
// non-loopback hosts so keep-alive transports cannot accidentally reach
// external endpoints in tests.
function guardRawHttp(mod: typeof http | typeof https, name: string): void {
  for (const method of ["request", "get"] as const) {
    const original = mod[method];
    Object.defineProperty(mod, method, {
      configurable: true,
      writable: true,
      value: function guardedRequest(this: unknown, ...args: unknown[]) {
        const host = effectiveRequestHost(args);
        if (host !== null && !isLoopbackHost(host)) {
          const target = `${name}://${host}`;
          unmockedFetches.push(target);
          throw new Error(`Network access is disabled in Functions unit tests (${name}.${method} ${target}).`);
        }
        return Reflect.apply(original, this, args);
      },
    });
  }
}
guardRawHttp(http, "http");
guardRawHttp(https, "https");
function fetchTarget(input: unknown): string {
  if (input instanceof Request) return input.url;
  return String(input);
}
global.fetch = async (input: string | URL | Request) => {
  const target = fetchTarget(input);
  unmockedFetches.push(target);
  throw new Error(
    `Network access is disabled in Functions unit tests (fetch ${target}). Mock fetch explicitly.`,
  );
};
function unmockedFetchFailure(): Error | null {
  if (!unmockedFetches.length) return null;
  return new Error(
    `Unmocked network fetch: ${unmockedFetches.splice(0).join(", ")}`,
  );
}
// Only in a process whose entry is a test file: a hook makes node:test
// report a run, so the --test runner that spawns one process per file, or
// a script that loads this preload, would otherwise print a report of its
// own. Those still fail the run on exit below.
if (
  /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? "") &&
  !process.execArgv.includes("--test")
) {
  const {afterEach}: typeof import("node:test") = require("node:test");
  afterEach(() => {
    const failure = unmockedFetchFailure();
    if (failure) throw failure;
  });
}
process.on("exit", () => {
  const failure = unmockedFetchFailure();
  if (!failure) return;
  console.error(failure.message);
  process.exitCode = 1;
});

module.exports = {
  DEAD_EMULATOR_HOST,
  MISSING_CREDENTIALS_PATH,
  UNIT_TEST_PROJECT,
};
