require("./setup.cts");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const { test, afterEach }: typeof import("node:test") = require("node:test");
const {
  THREEGGLE_PRODUCTION_URL,
  sendKeepAlivePost,
  threeggleEndpoint,
  threeggleRequest,
}: typeof import("../src/threeggleTransport") = require("../lib/functions/src/threeggleTransport");
const saved = { ...process.env };
afterEach(() => {
  for (const key of [
    "FUNCTIONS_EMULATOR",
    "THREEGGLE_LOCAL_MODE",
    "THREEGGLE_API_URL",
  ]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});
function isolated() {
  process.env.FUNCTIONS_EMULATOR = "true";
  process.env.THREEGGLE_LOCAL_MODE = "isolated";
  process.env.THREEGGLE_API_URL = "http://127.0.0.1:3321/api/time-tracking/v1";
}
test("emulator defaults to a no-network stub and rejects accidental production configuration", async () => {
  process.env.FUNCTIONS_EMULATOR = "true";
  delete process.env.THREEGGLE_LOCAL_MODE;
  delete process.env.THREEGGLE_API_URL;
  assert.equal(threeggleEndpoint(), null);
  assert.equal(
    (
      await threeggleRequest("synthetic", {
        client: "book-tracker",
        action: "context",
      })
    ).status,
    200,
  );
  // As on master: a URL without isolated mode is refused, not stubbed, and
  // that holds for the production URL a stray functions/.env.<project>
  // would load into the emulator.
  process.env.THREEGGLE_API_URL = "https://example.com/api/time-tracking/v1";
  assert.throws(threeggleEndpoint, /requires explicit isolated mode/);
  process.env.THREEGGLE_API_URL = THREEGGLE_PRODUCTION_URL;
  assert.throws(threeggleEndpoint, /requires explicit isolated mode/);
  // Isolated mode never falls back to the production default.
  process.env.THREEGGLE_LOCAL_MODE = "isolated";
  delete process.env.THREEGGLE_API_URL;
  assert.throws(threeggleEndpoint, /has not been configured/);
  isolated();
  assert.equal(threeggleEndpoint()?.port, "3321");
  for (const url of [
    "http://localhost:3321/api/time-tracking/v1",
    "https://example.com/api/time-tracking/v1",
    "http://127.0.0.1:3321/api/time-tracking/v1?token=x",
    "http://user:pass@127.0.0.1:3321/api/time-tracking/v1",
  ]) {
    process.env.THREEGGLE_API_URL = url;
    assert.throws(threeggleEndpoint);
  }
});
test("production accepts only configured HTTPS and never local modes or IP endpoints", () => {
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.THREEGGLE_LOCAL_MODE;
  for (const url of [
    "http://example.com/api/time-tracking/v1",
    "https://127.0.0.1/api/time-tracking/v1",
    "https://[::1]/api/time-tracking/v1",
    "https://localhost/api/time-tracking/v1",
    "https://192.168.1.1/api/time-tracking/v1",
  ]) {
    process.env.THREEGGLE_API_URL = url;
    assert.throws(threeggleEndpoint);
  }
  process.env.THREEGGLE_API_URL = "https://example.com/api/time-tracking/v1";
  assert.equal(threeggleEndpoint()?.href, "https://example.com/api/time-tracking/v1");
  process.env.THREEGGLE_LOCAL_MODE = "isolated";
  assert.throws(threeggleEndpoint);
  delete process.env.THREEGGLE_API_URL;
  assert.throws(threeggleEndpoint);
  delete process.env.THREEGGLE_LOCAL_MODE;
  process.env.THREEGGLE_API_URL = "";
  assert.throws(threeggleEndpoint, /has not been configured/);
});
test("production without THREEGGLE_API_URL uses Threeggle's public production endpoint", () => {
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.THREEGGLE_LOCAL_MODE;
  delete process.env.THREEGGLE_API_URL;
  assert.equal(
    threeggleEndpoint()?.href,
    "https://flexible-lapwing-141.convex.site/api/time-tracking/v1",
  );
});
test("transport freezes canonical bytes, refuses redirects and bounds response bodies", async (t) => {
  isolated();
  let sent: RequestInit | undefined;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      sent = init;
      return new Response(
        JSON.stringify({
          apiVersion: 1,
          ok: false,
          error: { code: "rate_limited", message: "Retry later." },
        }),
        { status: 429, headers: { "Retry-After": "12" } },
      );
    },
  );
  const result = await threeggleRequest("synthetic", {
    action: "context",
    client: "book-tracker",
  });
  assert.equal(sent?.redirect, "error");
  assert.ok(sent?.signal);
  assert.equal(
    sent?.body,
    JSON.stringify({ client: "book-tracker", action: "context" }),
  );
  assert.equal(result.retryAfter, 12);
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("x".repeat(262145)),
  );
  await assert.rejects(
    threeggleRequest("synthetic", {
      client: "book-tracker",
      action: "context",
    }),
    /size limit/,
  );
});

test("timer issue projection excludes descriptions, snapshots, tokens and raw errors", () => {
  require("../lib/functions/src");
  const {
    timerFailureIssue,
  }: typeof import("../src/timeTrackingQueue") = require("../lib/functions/src/timeTrackingQueue");
  const {
    initialQueue,
  }: typeof import("../../shared/timeTracking.ts") = require("../lib/shared/timeTracking");
  const row = initialQueue(
    {
      version: 2,
      action: "stop",
      operationId: "11111111-1111-4111-8111-111111111111",
      timerId: "22222222-2222-4222-8222-222222222222",
      bookId: "private-book",
      connection: {
        provider: "threeggle",
        revision: "r",
        serviceId: "s",
        accountId: "a",
        projectId: "p",
      },
      start: "2026-09-13T12:00:00.000Z",
      end: "2026-09-13T13:00:00.000Z",
      description: "PRIVATE TITLE",
      remote: null,
    },
    1,
  );
  row.errorCode = "PRIVATE RAW ERROR";
  const issue = timerFailureIssue(row);
  const serialized = JSON.stringify(issue);
  assert.equal(serialized.includes("PRIVATE"), false);
  assert.equal(serialized.includes("private-book"), false);
  assert.equal(issue.code, "unknown");
  const {
    decodeIssueReport,
  }: typeof import("../src/decoders") = require("../lib/functions/src/decoders");
  assert.throws(() => decodeIssueReport(issue));
});

// The client falls back to a durable local timer only on `unavailable`; a
// `failed-precondition` tells the reader their connection is broken. A
// throttled or failing Threeggle must read as the former.
test("inspect maps a throttled or failing Threeggle context or projects call to unavailable, a refusal to failed-precondition", async (t) => {
  const {inspectThreeggle}: typeof import("../src/timeTrackingConnections") =
    require("../lib/functions/src/timeTrackingConnections");
  delete process.env.FUNCTIONS_EMULATOR;
  delete process.env.THREEGGLE_LOCAL_MODE;
  process.env.THREEGGLE_API_URL = "https://threeggle.example/api/time-tracking/v1";
  const cases: Array<[number, string, string]> = [
    [429, "rate_limited", "unavailable"],
    [503, "index_not_ready", "unavailable"],
    [500, "index_not_ready", "unavailable"],
    [401, "unauthorized", "failed-precondition"],
    [403, "forbidden", "failed-precondition"],
  ];
  const context = {
    apiVersion: 1,
    ok: true,
    result: {
      serviceId: "service",
      accountId: "account",
      actions: ["context", "projects", "entry", "operation", "start", "stop", "create_interval"],
      serverTime: Date.now(),
      current: null,
      readiness: "ready",
      limits: {maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256},
    },
  };
  const reply = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});
  // The context call fails, and then, with a healthy context, the projects call.
  for (const failing of ["context", "projects"]) {
    for (const [status, code, expected] of cases) {
      t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        const {action} = JSON.parse(String(init.body)) as {action: string};
        return action === failing
          ? reply({apiVersion: 1, ok: false, error: {code, message: "x"}}, status)
          : reply(context);
      });
      await assert.rejects(inspectThreeggle("synthetic", failing === "projects"), (error: unknown) => {
        assert.ok(typeof error === "object" && error !== null && "code" in error && "message" in error);
        assert.equal(error.code, expected, `${failing} HTTP ${status}`);
        // An outage must not tell the reader Threeggle refused them.
        assert.equal(
          String(error.message).includes("refused"),
          failing === "context" && expected === "failed-precondition",
          `${failing} HTTP ${status}: ${String(error.message)}`,
        );
        return true;
      });
      t.mock.restoreAll();
    }
  }
});

test("keep-alive transport reuses sockets, retries once on a stale reused socket, enforces absolute deadlines, refuses redirects and bounds bodies", async (t) => {
  const http: typeof import("node:http") = require("node:http");
  const sockets = new Set<unknown>();
  let mode: "ok" | "drop-once" | "redirect" | "oversize" | "trickle" = "ok";
  let dropped = false;
  const okPayload = JSON.stringify({
    apiVersion: 1,
    ok: true,
    result: {
      serviceId: "service",
      accountId: "account",
      actions: ["context", "projects", "entry", "operation", "start", "stop", "create_interval"],
      serverTime: Date.now(),
      current: null,
      readiness: "ready",
      limits: {maxIntervalDurationMs: 2678400000, maxOverlapReadDocuments: 256},
    },
  });
  const server = http.createServer((req, res) => {
    sockets.add(req.socket);
    if (mode === "drop-once" && !dropped) {
      dropped = true;
      req.socket.destroy();
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, {Location: "http://127.0.0.1/other"});
      res.end();
      return;
    }
    if (mode === "oversize") {
      res.writeHead(200, {"Content-Type": "application/json"});
      res.end("x".repeat(262145));
      return;
    }
    if (mode === "trickle") {
      res.writeHead(200, {"Content-Type": "application/json"});
      res.write("{");
      const iv = setInterval(() => {
        if (!res.destroyed) res.write(" ");
      }, 20);
      res.on("close", () => clearInterval(iv));
      return;
    }
    res.writeHead(200, {"Content-Type": "application/json", Connection: "keep-alive"});
    res.end(okPayload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = new URL(`http://127.0.0.1:${address.port}/api/time-tracking/v1`);
  const payload = JSON.stringify({client: "book-tracker", action: "context"});

  const first = await sendKeepAlivePost(url, "synthetic", payload, true);
  assert.equal(first.status, 200);
  const second = await sendKeepAlivePost(url, "synthetic", payload, true);
  assert.equal(second.status, 200);
  assert.equal(sockets.size, 1, "two back-to-back calls reuse one keep-alive socket");

  mode = "drop-once";
  const recovered = await sendKeepAlivePost(url, "synthetic", payload, true);
  assert.equal(recovered.status, 200);
  assert.equal(dropped, true, "reused socket drop was retried once transparently");

  mode = "redirect";
  await assert.rejects(
    sendKeepAlivePost(url, "synthetic", payload, true),
    /redirect/i,
  );

  mode = "oversize";
  await assert.rejects(
    sendKeepAlivePost(url, "synthetic", payload, true),
    /size limit/,
  );

  mode = "trickle";
  await assert.rejects(
    sendKeepAlivePost(url, "synthetic", payload, true, 90),
    /timed out/i,
  );

  // Saturate all 4 agent sockets and confirm a 5th queued request rejects at its
  // absolute deadline without waiting for an occupied socket to free up.
  const blockers = Array.from({length: 4}, () =>
    sendKeepAlivePost(url, "synthetic", payload, false, 400).catch(() => undefined),
  );
  const queuedStart = Date.now();
  await assert.rejects(
    sendKeepAlivePost(url, "synthetic", payload, false, 30),
    /timed out/i,
  );
  assert.ok(Date.now() - queuedStart < 150, "queued request must abort at its deadline, not wait on saturated sockets");
  await Promise.all(blockers);
});
