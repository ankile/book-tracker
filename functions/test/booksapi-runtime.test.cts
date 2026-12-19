require("./setup.cts");

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const test: typeof import("node:test").test = require("node:test");
const {getFirestore}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");
const {logger}: typeof import("firebase-functions") = require("firebase-functions");

type TestContext = import("node:test").TestContext;
type UserData = Record<string, unknown> | undefined;
interface Deployed {
  booksapi: {
    lookupisbn: {
      run(data: unknown, context: unknown): Promise<{
        volume: import("../src/decoders").GoogleVolumeInfo | null;
      }>;
    };
  };
}

process.env.FUNCTIONS_CONFIG_EXPORT = JSON.stringify({
  booksapi: {url: "https://books.example/volumes", key: "secret"},
});

const deployed: Deployed = require("../lib/functions/src");
const db = getFirestore();
const authContext = {auth: {uid: "owner", token: {email_verified: true}}};

// The only Firestore the lookup touches is the caller's user document; any
// other access (a quota transaction, say) hits the dead emulator host and
// fails the test.
function installUserStore(
  t: TestContext,
  userData: UserData = {},
  respond: (answer: () => void) => void = (answer) => answer(),
): {userReads(): number} {
  let userReads = 0;
  t.mock.method(db, "collection", (name: string) => {
    assert.equal(name, "users");
    return {doc: (uid: string) => {
      assert.equal(uid, "owner");
      return {get: () => new Promise((resolve) => {
        userReads += 1;
        respond(() => resolve({
          exists: userData !== undefined,
          get: (field: string) => userData?.[field],
        }));
      })};
    }};
  });
  return {userReads: () => userReads};
}

const lifeVolume = () => new Response(JSON.stringify({
  totalItems: 1,
  items: [{
    volumeInfo: {
      title: "Life",
      authors: ["Keith Richards", "James Fox"],
      pageCount: 576,
      imageLinks: {thumbnail: "http://books.example/life.jpg"},
    },
  }],
}), {status: 200});

test("lookupisbn rejects unverified accounts before any read, and a deleted account's refusal wins over the lookup", async (t) => {
  const store = installUserStore(t, {deletedAt: {seconds: 1}});
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return lifeVolume();
  });
  await assert.rejects(
    deployed.booksapi.lookupisbn.run(
      {isbn: "9780000000002"},
      {auth: {uid: "owner", token: {email_verified: false}}},
    ),
    (error) => hasCode(error, "failed-precondition") && messageMatches(error, /Verify your email/),
  );
  assert.equal(store.userReads(), 0);
  assert.equal(fetchCalls, 0);
  await assert.rejects(
    deployed.booksapi.lookupisbn.run({isbn: "9780000000002"}, authContext),
    (error) => hasCode(error, "failed-precondition") &&
      messageMatches(error, /account has been deleted/),
  );
  assert.equal(store.userReads(), 1);
});

// Both settle as rejections: the account check (deleted) and the lookup
// (a non-transient Google answer). The refusal is what the caller sees.
test("a deleted account's refusal wins over a failed lookup", async (t) => {
  installUserStore(t, {deletedAt: {seconds: 1}});
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return new Response("forbidden", {status: 403});
  });
  await assert.rejects(
    deployed.booksapi.lookupisbn.run({isbn: "9780316034418"}, authContext),
    (error) => hasCode(error, "failed-precondition") &&
      messageMatches(error, /account has been deleted/),
  );
  assert.equal(fetchCalls, 1, "the lookup ran and failed alongside the refusal");
});

test("lookupisbn asks Google Books while the account check is still in flight", async (t) => {
  let answerUserRead!: () => void;
  installUserStore(t, {}, (answer) => {answerUserRead = answer;});
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return lifeVolume();
  });
  const pending = deployed.booksapi.lookupisbn.run({isbn: "9780316034418"}, authContext);
  await new Promise(setImmediate);
  assert.equal(fetchCalls, 1, "the lookup does not wait for the user read");
  answerUserRead();
  assert.equal((await pending).volume?.title, "Life");
});

test("lookupisbn returns sanitized partial metadata", async (t) => {
  installUserStore(t);
  let requestedUrl: string | URL | Request | undefined;
  let requestSignal: AbortSignal | null | undefined;
  t.mock.method(global, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    requestedUrl = url;
    requestSignal = init?.signal;
    return new Response(JSON.stringify({
      totalItems: 1,
      items: [{
        volumeInfo: {
          title: "The Book",
          authors: ["Ada", "", 7],
          pageCount: 0,
          publisher: null,
        },
      }],
    }), {status: 200});
  });

  assert.deepEqual(
    await deployed.booksapi.lookupisbn.run(
      {isbn: "9780000000002"},
      authContext,
    ),
    {volume: {title: "The Book", authors: ["Ada"], pageCount: 0}},
  );
  assert.equal(
    requestedUrl,
    "https://books.example/volumes?key=secret&q=isbn:9780000000002&country=NO",
  );
  assert.ok(requestSignal instanceof AbortSignal);
});

test("lookupisbn retries a transient Google Books failure once", async (t) => {
  installUserStore(t);
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return fetchCalls < 2 ? new Response("temporarily unavailable", {status: 503}) : lifeVolume();
  });

  assert.deepEqual(
    await deployed.booksapi.lookupisbn.run(
      {isbn: "9780316034418"},
      authContext,
    ),
    {volume: {
      title: "Life",
      authors: ["Keith Richards", "James Fox"],
      pageCount: 576,
      imageLinks: {thumbnail: "http://books.example/life.jpg"},
    }},
  );
  assert.equal(fetchCalls, 2);
});

test("lookupisbn does not retry a non-transient Google Books rejection", async (t) => {
  installUserStore(t);
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return new Response("forbidden", {status: 403});
  });

  await assert.rejects(
    deployed.booksapi.lookupisbn.run(
      {isbn: "9780316034418"},
      authContext,
    ),
    (error) => hasCode(error, "internal"),
  );
  assert.equal(fetchCalls, 1);
});

test("lookupisbn stops after two transient Google Books failures", async (t) => {
  installUserStore(t);
  let fetchCalls = 0;
  t.mock.method(global, "fetch", async () => {
    fetchCalls += 1;
    return new Response("temporarily unavailable", {status: 503});
  });

  await assert.rejects(
    deployed.booksapi.lookupisbn.run(
      {isbn: "9780316034418"},
      authContext,
    ),
    (error) => hasCode(error, "unavailable"),
  );
  assert.equal(fetchCalls, 2);
});

// AbortSignal.timeout runs on Node's internal timers, which mock timers do
// not drive, so the test stands in its own signals and fires them by hand.
test("a hung Google Books request is cut off by its 5 s attempt deadline inside an 8 s total", {timeout: 5_000}, async (t) => {
  installUserStore(t);
  const timeouts = new Map<number, AbortController>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    timeouts.set(ms, controller);
    return controller.signal;
  });
  let fetchCalls = 0;
  t.mock.method(global, "fetch", (_url: unknown, init?: RequestInit) => {
    fetchCalls += 1;
    // A request that never answers, released only by its signal, as fetch is.
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
  const pending = deployed.booksapi.lookupisbn.run({isbn: "9780316034418"}, authContext);
  await new Promise(setImmediate);
  assert.deepEqual([...timeouts.keys()].sort(), [5_000, 8_000]);
  timeouts.get(5_000)?.abort(new DOMException("attempt timed out", "TimeoutError"));
  await assert.rejects(pending, (error) => hasCode(error, "unavailable") &&
    messageMatches(error, /did not answer in time/));
  assert.equal(fetchCalls, 1);
});

test("the Functions emulator returns a local miss without outbound fetch", async (t) => {
  const previous = process.env.FUNCTIONS_EMULATOR;
  process.env.FUNCTIONS_EMULATOR = "true";
  t.after(() => {
    if (previous === undefined) {
      delete process.env.FUNCTIONS_EMULATOR;
    } else {
      process.env.FUNCTIONS_EMULATOR = previous;
    }
  });
  const store = installUserStore(t);
  t.mock.method(global, "fetch", async () => {
    throw new Error("The Functions emulator must not call Google Books.");
  });

  assert.deepEqual(
    await deployed.booksapi.lookupisbn.run(
      {isbn: "9780000000002"},
      authContext,
    ),
    {volume: null},
  );
  assert.equal(store.userReads(), 1);
});

test("lookupisbn logs structured duration and coldStart without ISBN or title", async (t) => {
  installUserStore(t);
  t.mock.method(global, "fetch", async () => lifeVolume());
  const logs: Array<[string, Record<string, unknown>]> = [];
  t.mock.method(logger, "info", (event: string, fields: Record<string, unknown>) => {
    logs.push([event, fields]);
  });
  await deployed.booksapi.lookupisbn.run({isbn: "9780316034418"}, authContext);
  const entry = logs.find(([event]) => event === "booksapi.lookup_isbn");
  assert.ok(entry);
  assert.equal(typeof entry[1].coldStart, "boolean");
  assert.equal(entry[1].found, true);
  assert.equal(entry[1].emulator, false);
  assert.equal(typeof entry[1].durationMs, "number");
  assert.equal(JSON.stringify(entry[1]).includes("9780316034418"), false);
  assert.equal(JSON.stringify(entry[1]).includes("Life"), false);
});

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code;
}

function messageMatches(error: unknown, pattern: RegExp): boolean {
  return error instanceof Error && pattern.test(error.message);
}
