require("./setup.cts");

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {readFileSync}: typeof import("node:fs") = require("node:fs");
const {join}: typeof import("node:path") = require("node:path");
const test: typeof import("node:test").test = require("node:test");
const {Timestamp}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");

const {
  renderNotFoundDocument,
  renderProfileDocument,
  renderSitemap,
}: typeof import("../src/publicProfileRenderer") = require("../lib/functions/src/publicProfileRenderer");
const {gunzipSync}: typeof import("node:zlib") = require("node:zlib");
const {
  MISS_BUDGET_EXHAUSTED,
  encodeResponse,
  publicProfileView,
  SITEMAP_MAX_PROFILES,
  SITEMAP_READ_CONCURRENCY,
  SITEMAP_SCAN_BUDGET_MS,
  SITEMAP_SCAN_DEADLINE_MS,
  RESPONSE_CACHE_OPTIONS,
  acceptsGzip,
  cachedPublicWebResponse,
  createTtlCache,
  logCacheEvent,
  RELEASE_PARAMETER,
  RENDERED_FOR_RELEASE_HEADER,
  requestedRelease,
  resolvePublicWebRequest,
  servePublicWeb,
}: typeof import("../src/publicWeb") = require("../lib/functions/src/publicWeb");

const {logger}: typeof import("firebase-functions") = require("firebase-functions");

type PublicProfile = import("../src/decoders").PublicProfile;
type PublicWebRepository = import("../src/publicWeb").PublicWebRepository;
type PublicWebResponse = import("../src/publicWeb").PublicWebResponse;
type TtlCache = import("../src/publicWeb").TtlCache<PublicWebResponse>;

const shell = readFileSync(
  join(__dirname, "..", "assets", "profile-shell.html"),
  "utf8",
);

function profile(
  username = "ada-lovelace",
  overrides: Partial<PublicProfile> = {},
): PublicProfile {
  return {
    username,
    uid: "owner",
    public: true,
    givenName: "Ada",
    familyName: "Lovelace",
    links: [{type: "homepage", value: "https://example.com/?x=1&y=2"}],
    stats: {
      totalBooks: 12,
      finishedBooks: 10,
      readingBooks: 2,
      totalTimeReadHours: 80,
      totalPagesRead: 3200,
      booksPerYear: 8.5,
      avgTimePerBook: 480,
      authors: 9,
    },
    records: null,
    years: [{year: 2026, count: 10, hours: 80, pages: 3200}],
    days: [{day: "2026-08-20", pagesRead: 120, timeRead: 95, sessions: 1}],
    updatedAt: Timestamp.fromDate(new Date("2026-08-24T12:00:00.000Z")),
    ...overrides,
  };
}

function storedProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const {username: _username, ...stored} = profile();
  return {...stored, ...overrides};
}

function repository({
  profiles = {},
  discoveries = {},
}: {
  profiles?: Record<string, unknown>;
  discoveries?: Record<string, unknown>;
} = {}): PublicWebRepository {
  return {
    getProfile: async (username: string) => profiles[username] ?? null,
    getDiscovery: async (username: string) => discoveries[username] ?? null,
    listDiscoveries: async () => Object.entries(discoveries).map(([id, value]) => ({
      id,
      value,
    })),
  };
}

const marker = {
  uid: "owner",
  createdAt: Timestamp.fromDate(new Date("2026-08-25T12:00:00.000Z")),
};

test("renders a complete, escaped, indexable profile document", () => {
  const adaProfile = profile("ada-lovelace", {
    givenName: "Ada </script><script>",
  });
  const html = renderProfileDocument(shell, adaProfile, true, publicProfileView(adaProfile));

  assert.match(html, /Ada &lt;\/script&gt;&lt;script&gt; Lovelace&#39;s reading profile \| Book Tracker/);
  assert.doesNotMatch(html, /Ada <\/script><script>/);
  assert.match(html, /name="robots" content="index,follow,max-image-preview:large"/);
  assert.match(html, /rel="canonical" href="https:\/\/book\.ankile\.com\/profiles\/ada-lovelace"/);
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:image" content="https:\/\/book\.ankile\.com\/social\/profile-card\.jpg"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  const structuredDataMatch = html.match(
    /<script data-server-profile-meta type="application\/ld\+json">([^<]+)<\/script>/,
  );
  assert.ok(structuredDataMatch);
  // The profile is inlined so the SPA hydrates without a fetch. It carries
  // the same wire shape as /profiles/<username>.json and is escaped so a
  // value containing </script> cannot break out of the block.
  const bootstrapMatch = html.match(
    /<script id="profile-bootstrap" type="application\/json">([^<]*)<\/script>/,
  );
  assert.ok(bootstrapMatch, "the profile bootstrap script is present");
  assert.doesNotMatch(html, /Ada <\/script><script>/);
  const bootstrap = JSON.parse(bootstrapMatch[1]);
  assert.deepEqual(bootstrap, publicProfileView(adaProfile));
  assert.equal(bootstrap.username, "ada-lovelace");
  assert.equal(bootstrap.givenName, "Ada </script><script>");

  const structuredData = JSON.parse(structuredDataMatch[1]);
  assert.equal(structuredData["@type"], "ProfilePage");
  assert.equal(structuredData.mainEntity["@type"], "Person");
  assert.equal(structuredData.mainEntity.name, "Ada </script><script> Lovelace");
  assert.equal(structuredData.mainEntity.alternateName, "@ada-lovelace");
  assert.deepEqual(structuredData.mainEntity.sameAs, ["https://example.com/?x=1&y=2"]);
  assert.match(html, /Books read/);
  assert.match(html, /3,200/);
  assert.match(html, /href="https:\/\/example\.com\/\?x=1&amp;y=2"/);
  assert.match(html, /_app\/immutable\/entry\/start\.[A-Za-z0-9_-]+\.js/);
  assert.match(html, /document\.documentElement\.classList\.add\('js'\)/);
  assert.match(html, /html\.js #profile-snapshot-slot:not\(:empty\)/);
});

test("renders public unlisted profiles with noindex", () => {
  const plainProfile = profile();
  const html = renderProfileDocument(shell, plainProfile, false, publicProfileView(plainProfile));
  assert.match(html, /name="robots" content="noindex,follow"/);
  assert.match(html, /<h1>Ada Lovelace<\/h1>/);
});

test("renders unavailable profiles without leaking a username", () => {
  const html = renderNotFoundDocument(shell);
  assert.match(html, /name="robots" content="noindex,nofollow"/);
  assert.match(html, /This profile was not found\./);
  assert.doesNotMatch(html, /ada-lovelace/);
});

test("request resolver enforces public and discovery state", async () => {
  const publicProfile = storedProfile();
  const searchable = repository({
    profiles: {"ada-lovelace": publicProfile},
    discoveries: {"ada-lovelace": marker},
  });
  const listed = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace"},
    searchable,
    shell,
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
  assert.match(listed.body, /index,follow/);

  const unlisted = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace"},
    repository({profiles: {"ada-lovelace": publicProfile}}),
    shell,
  );
  assert.equal(unlisted.status, 200);
  assert.match(unlisted.body, /noindex,follow/);

  for (const hidden of [
    repository(),
    repository({profiles: {"ada-lovelace": {...publicProfile, public: false}}}),
  ]) {
    const response = await resolvePublicWebRequest(
      {method: "GET", path: "/profiles/ada-lovelace"},
      hidden,
      shell,
    );
    assert.equal(response.status, 404);
    assert.equal(response.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
    assert.match(response.body, /noindex,nofollow/);
    assert.doesNotMatch(response.body, /ada-lovelace/);
  }
});

test("request resolver validates routes and HEAD without a response body", async () => {
  const profiles = repository({profiles: {"ada-lovelace": storedProfile()}});
  const head = await resolvePublicWebRequest(
    {method: "HEAD", path: "/profiles/ada-lovelace"},
    profiles,
    shell,
  );
  assert.equal(head.status, 200);
  assert.equal(head.body, "");

  const invalid = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/Bad%20Slug"},
    profiles,
    shell,
  );
  assert.equal(invalid.status, 404);
  assert.equal(invalid.headers["Cache-Control"], "public, max-age=60, s-maxage=300");

  const method = await resolvePublicWebRequest(
    {method: "POST", path: "/profiles/ada-lovelace"},
    profiles,
    shell,
  );
  assert.equal(method.status, 405);
  assert.equal(method.headers.Allow, "GET, HEAD");
  assert.equal(method.headers["Cache-Control"], "no-store");
});

test("profile JSON projection serves public profiles without the owner uid", async () => {
  const records = {
    momentum: {recentPagesPerDay: 40, lifetimePagesPerDay: 25, ratio: 1.6},
    superlatives: {
      biggestDay: {day: "2026-08-20", pages: 120},
      longestSession: {minutes: 95},
      medianSessionMinutes: 30,
      fastestFinish: {days: 3, pageCount: 300},
    },
  };
  const repo = repository({profiles: {"ada-lovelace": {...storedProfile(), records}}});
  const response = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace.json"},
    repo,
    shell,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers["Content-Type"], "application/json; charset=utf-8");
  assert.equal(response.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
  const body = JSON.parse(response.body);
  assert.deepEqual(Object.keys(body).sort(), [
    "days", "familyName", "givenName", "links", "records", "stats",
    "updatedAt", "username", "years",
  ]);
  assert.equal(body.username, "ada-lovelace");
  assert.equal(body.updatedAt, "2026-08-24T12:00:00.000Z");
  assert.deepEqual(body.records, records);
  assert.deepEqual(body.links, [{type: "homepage", value: "https://example.com/?x=1&y=2"}]);
  assert.doesNotMatch(response.body, /owner/);

  const head = await resolvePublicWebRequest(
    {method: "HEAD", path: "/profiles/ada-lovelace.json"},
    repo,
    shell,
  );
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
});

test("profile JSON projection answers missing, private, and invalid names identically", async () => {
  const cases: Array<[PublicWebRepository, string]> = [
    [repository(), "/profiles/ada-lovelace.json"],
    [repository({profiles: {"ada-lovelace": storedProfile({public: false})}}), "/profiles/ada-lovelace.json"],
    [repository({profiles: {"ada-lovelace": storedProfile()}}), "/profiles/Ada-Lovelace.json"],
    [repository({profiles: {"ada-lovelace": storedProfile()}}), "/profiles/ada-lovelace.json.json"],
  ];
  for (const [repo, path] of cases) {
    const response = await resolvePublicWebRequest({method: "GET", path}, repo, shell);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers["Content-Type"], "application/json; charset=utf-8");
    assert.equal(response.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
    assert.deepEqual(JSON.parse(response.body), {error: "not-found"});
  }
  const method = await resolvePublicWebRequest(
    {method: "POST", path: "/profiles/ada-lovelace.json"},
    repository(),
    shell,
  );
  assert.equal(method.status, 405);
});

test("the page issues the profile and marker reads together, not one after the other", async () => {
  let releaseProfile!: (value: unknown) => void;
  const order: string[] = [];
  const repo = repository({discoveries: {"ada-lovelace": marker}});
  repo.getProfile = () => {
    order.push("profile");
    return new Promise((resolve) => {releaseProfile = resolve;});
  };
  const discovery = repo.getDiscovery;
  repo.getDiscovery = (username, signal) => {
    order.push("discovery");
    return discovery(username, signal);
  };
  const pending = resolvePublicWebRequest({method: "GET", path: "/profiles/ada-lovelace"}, repo, shell);
  await new Promise(setImmediate);
  // Both reads are out before the profile has answered.
  assert.deepEqual(order.sort(), ["discovery", "profile"]);
  releaseProfile(storedProfile());
  const response = await pending;
  assert.equal(response.status, 200);
  assert.match(response.body, /name="robots" content="index,follow/);
});

test("a missing or private profile is the same 404 whatever the marker read does", async () => {
  const outcomes: Record<string, () => Promise<unknown>> = {
    "marker present": async () => marker,
    "marker missing": async () => null,
    "marker read failed": async () => {throw Object.assign(new Error("unavailable"), {code: 14});},
  };
  const bodies = new Set<string>();
  for (const [label, getDiscovery] of Object.entries(outcomes)) {
    for (const profiles of [{}, {"ada-lovelace": storedProfile({public: false})}]) {
      const repo = repository({profiles});
      repo.getDiscovery = getDiscovery;
      const response = await resolvePublicWebRequest({method: "GET", path: "/profiles/ada-lovelace"}, repo, shell);
      assert.equal(response.status, 404, label);
      bodies.add(JSON.stringify(response));
    }
  }
  assert.equal(bodies.size, 1);
});

test("ttl cache shares in-flight loads, expires, evicts LRU, drops failures, and meters misses", async () => {
  let clock = 1_000;
  const cache = createTtlCache<string>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2, maxMissesPerWindow: 4, windowMs: 60_000, now: () => clock,
  });
  let loads = 0;
  const load = (value: string) => async () => {
    loads += 1;
    return value;
  };

  const a1 = cache.get("a", load("a"));
  const a2 = cache.get("a", load("a"));
  assert.equal(a1, a2);
  assert.equal(await a1, "a");
  assert.equal(loads, 1);

  clock += 59_999;
  assert.equal(await cache.get("a", load("a")), "a");
  assert.equal(loads, 1);
  clock += 1;
  assert.equal(await cache.get("a", load("a")), "a");
  assert.equal(loads, 2);

  // maxEntries 2: touching "a" makes "b" the least recently used, so a
  // third key evicts "b", not "a".
  await cache.get("b", load("b"));
  await cache.get("a", load("a"));
  await cache.get("c", load("c"));
  assert.equal(loads, 4);
  assert.equal(await cache.get("a", load("a")), "a");
  assert.equal(loads, 4);
  assert.equal(await cache.get("b", load("b")), "b");
  assert.equal(loads, 5);
  // The window budget is 4 loads (a again, b, c, b again); a fifth distinct
  // key is refused without loading.
  assert.equal(cache.get("d", load("d")), MISS_BUDGET_EXHAUSTED);
  assert.equal(loads, 5);
  // Cached keys still serve while the budget is exhausted.
  assert.equal(await cache.get("b", load("b")), "b");
  assert.equal(loads, 5);

  clock += 60_000;
  assert.equal(await cache.get("d", load("d")), "d");
  assert.equal(loads, 6);

  // A rejected load propagates and leaves nothing behind: the next call
  // loads again.
  const broken = cache.get("broken", async () => {
    loads += 1;
    throw new Error("firestore unavailable");
  });
  assert.ok(broken instanceof Promise);
  await assert.rejects(broken, /firestore unavailable/);
  assert.equal(await cache.get("broken", load("repaired")), "repaired");
  assert.equal(loads, 8);
});

test("ttl cache pools transient values apart, serves retained ones stale, and drops replaced entries", async () => {
  assert.throws(
    () => createTtlCache({ttlMs: 60_000, staleTtlMs: 60_000, maxEntries: 1, maxTransientEntries: 1, maxMissesPerWindow: 1, windowMs: 1}),
    /staleTtlMs must exceed ttlMs/,
  );
  let clock = 1_000;
  const cache = createTtlCache<string>({
    ttlMs: 60_000,
    staleTtlMs: 300_000,
    maxEntries: 2,
    maxTransientEntries: 2,
    maxMissesPerWindow: 3,
    windowMs: 30_000,
    retain: (value) => value !== "miss",
    now: () => clock,
  });
  let loads = 0;
  const load = (value: string) => async () => {
    loads += 1;
    return value;
  };

  await cache.get("a", load("a"));
  await cache.get("b", load("b"));
  assert.equal(await cache.get("x", load("miss")), "miss");
  assert.equal(loads, 3);
  // Budget spent; a transient repeat is still free.
  assert.equal(cache.get("y", load("y")), MISS_BUDGET_EXHAUSTED);
  assert.equal(await cache.get("x", load("miss")), "miss");
  assert.equal(await cache.get("a", load("a")), "a");
  assert.equal(loads, 3);

  // New window, "a" and "b" past ttlMs. Three transient loads spend the
  // budget and overflow the transient pool (cap 2) — without touching the
  // retained pool, so "a" and "b" are served stale rather than refused.
  clock += 60_000;
  for (const key of ["x2", "y2", "z2"]) assert.equal(await cache.get(key, load("miss")), "miss");
  assert.equal(loads, 6);
  assert.equal(await cache.get("a", load("a")), "a");
  assert.equal(await cache.get("b", load("b")), "b");
  assert.equal(cache.get("x2", load("miss")), MISS_BUDGET_EXHAUSTED);
  assert.equal(await cache.get("y2", load("miss")), "miss");
  assert.equal(loads, 6);

  // "a" reloads as transient: the retained entry is dropped, not kept for
  // stale service.
  clock += 30_000;
  assert.equal(await cache.get("a", load("miss")), "miss");
  assert.equal(await cache.get("p", load("miss")), "miss");
  assert.equal(await cache.get("a", load("a")), "miss");
  // Touching "a" made "p" the transient pool's LRU, so "q" evicts "p".
  assert.equal(await cache.get("q", load("miss")), "miss");
  assert.equal(loads, 9);
  assert.equal(await cache.get("a", load("a")), "miss");
  assert.equal(cache.get("p", load("miss")), MISS_BUDGET_EXHAUSTED);
  assert.equal(loads, 9);
  clock += 60_000;
  for (const key of ["r", "s", "t"]) assert.equal(await cache.get(key, load("miss")), "miss");
  assert.equal(loads, 12);
  assert.equal(cache.get("a", load("a")), MISS_BUDGET_EXHAUSTED);
  assert.equal(await cache.get("b", load("b")), "b");
  assert.equal(loads, 12);

  // 300 s after its load "b" is past staleTtlMs and refused like any key.
  clock += 150_000;
  for (const key of ["u", "v", "w"]) assert.equal(await cache.get(key, load("miss")), "miss");
  assert.equal(loads, 15);
  assert.equal(cache.get("b", load("b")), MISS_BUDGET_EXHAUSTED);
});

test("cached responses serve repeats without reads, share HEAD with GET, and 503 past the budget", async () => {
  let clock = 1_000;
  const cache = createTtlCache<PublicWebResponse>({
    ttlMs: 60_000,
    staleTtlMs: 300_000,
    maxEntries: 100,
    maxTransientEntries: 100,
    maxMissesPerWindow: 2,
    windowMs: 60_000,
    retain: (response) => response.status === 200,
    now: () => clock,
  });
  let reads = 0;
  const repo = {
    getProfile: async (username: string) => {
      reads += 1;
      return username === "ada-lovelace" ? storedProfile() : null;
    },
    getDiscovery: async () => null,
    listDiscoveries: async () => [],
  };
  const get = (path: string, method = "GET") =>
    cachedPublicWebResponse({method, path}, repo, shell, cache);

  const first = await get("/profiles/ada-lovelace.json");
  const second = await get("/profiles/ada-lovelace.json");
  assert.equal(first.status, 200);
  assert.equal(second.body, first.body);
  assert.equal(reads, 1);
  const head = await get("/profiles/ada-lovelace.json", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers["Content-Type"], "application/json; charset=utf-8");
  assert.equal(reads, 1);

  const miss = await get("/profiles/nobody-here.json");
  assert.equal(miss.status, 404);
  assert.equal(reads, 2);
  // Budget spent: a repeated 404 is memoised, a new name is refused.
  assert.equal((await get("/profiles/nobody-here.json")).status, 404);
  const refused = await get("/profiles/another-name.json");
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["Cache-Control"], "no-store");
  assert.equal(refused.headers["Retry-After"], "60");
  assert.equal(reads, 2);
  assert.equal((await get("/profiles/ada-lovelace.json")).status, 200);
  // 405 never consults the cache or Firestore.
  const method = await get("/profiles/ada-lovelace.json", "POST");
  assert.equal(method.status, 405);
  assert.equal(reads, 2);

  // Next window: two unknown names spend the budget again; the profile,
  // now past its minute, is served stale instead of refused.
  clock += 60_000;
  assert.equal((await get("/profiles/another-name.json")).status, 404);
  assert.equal((await get("/profiles/third-name.json")).status, 404);
  assert.equal(reads, 4);
  assert.equal((await get("/profiles/fourth-name.json")).status, 503);
  assert.equal((await get("/profiles/ada-lovelace.json")).status, 200);
  assert.equal((await get("/profiles/ada-lovelace", "HEAD")).status, 503);
  assert.equal(reads, 4);

  // Budget back: the stale profile refreshes with a read.
  clock += 60_000;
  assert.equal((await get("/profiles/ada-lovelace.json")).status, 200);
  assert.equal(reads, 5);
});

test("sitemap includes only public profiles with matching discovery owners", async () => {
  const result = await resolvePublicWebRequest(
    {method: "GET", path: "/sitemap.xml"},
    repository({
      profiles: {
        "ada-lovelace": storedProfile(),
        "grace-hopper": storedProfile({
          uid: "grace",
          givenName: "Grace",
          familyName: "Hopper",
        }),
        "private-reader": storedProfile({public: false}),
      },
      discoveries: {
        "ada-lovelace": marker,
        "grace-hopper": marker,
        "missing-reader": marker,
        "private-reader": marker,
      },
    }),
    shell,
  );

  assert.equal(result.status, 200);
  assert.equal(result.headers["Content-Type"], "application/xml; charset=utf-8");
  assert.match(result.body, /profiles\/ada-lovelace/);
  assert.doesNotMatch(result.body, /grace-hopper|missing-reader|private-reader/);
  assert.match(result.body, /<lastmod>2026-08-24T12:00:00\.000Z<\/lastmod>/);
});

test("sitemap skips a malformed profile or marker instead of failing", async () => {
  const result = await resolvePublicWebRequest(
    {method: "GET", path: "/sitemap.xml"},
    repository({
      profiles: {
        "ada-lovelace": storedProfile(),
        "broken-profile": storedProfile({uid: "broken", updatedAt: "not a timestamp"}),
        "broken-marker": storedProfile({uid: "marked"}),
        "Bad Slug": storedProfile({uid: "slug"}),
      },
      discoveries: {
        "ada-lovelace": marker,
        "broken-profile": {...marker, uid: "broken"},
        "broken-marker": {uid: 42},
        "Bad Slug": {...marker, uid: "slug"},
      },
    }),
    shell,
  );

  assert.equal(result.status, 200);
  assert.match(result.body, /profiles\/ada-lovelace/);
  assert.doesNotMatch(result.body, /broken-profile|broken-marker|Bad Slug/);
});

test("a public profile that fails to decode is a memoised 404 on both routes, not a 500", async () => {
  const calls = {profile: 0};
  const broken = {
    getProfile: async () => {
      calls.profile += 1;
      return storedProfile({days: [{day: "2026-08-20", pagesRead: "junk"}]});
    },
    getDiscovery: async () => marker,
    listDiscoveries: async () => [],
  };
  const html = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace"}, broken, shell,
  );
  assert.equal(html.status, 404);
  assert.equal(html.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
  assert.match(html.body, /<!doctype html>/i);
  const json = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace.json"}, broken, shell,
  );
  assert.equal(json.status, 404);
  assert.deepEqual(JSON.parse(json.body), {error: "not-found"});
  assert.equal(calls.profile, 2);

  // Through the cache the 404 is transient-pooled: a repeated hostile URL
  // costs no read and no budget after the first miss.
  const cache = createTtlCache<PublicWebResponse>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 3, windowMs: 60_000, retain: (r) => r.status === 200,
  });
  for (let i = 0; i < 10; i += 1) {
    const result = await cachedPublicWebResponse(
      {method: "GET", path: "/profiles/ada-lovelace.json"}, broken, shell, cache,
    );
    assert.equal(result.status, 404);
  }
  assert.equal(calls.profile, 3);
});

test("sitemap bounds its scan and reads profiles in batches, never all at once", async () => {
  let requestedLimit = null;
  let inflight = 0;
  let peak = 0;
  const count = SITEMAP_READ_CONCURRENCY * 3 + 7;
  const discoveries = Object.fromEntries(
    Array.from({length: count}, (_, i) => [`user-${String(i).padStart(4, "0")}`, {...marker, uid: `u${i}`}]),
  );
  const batched = {
    getProfile: async (username: string) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((resolve) => setImmediate(resolve));
      inflight -= 1;
      return storedProfile({uid: `u${username.slice(5).replace(/^0+/, "") || "0"}`});
    },
    getDiscovery: async () => null,
    listDiscoveries: async (limit: number) => {
      requestedLimit = limit;
      return Object.entries(discoveries).slice(0, limit).map(([id, value]) => ({id, value}));
    },
  };
  const result = await resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, batched, shell);
  assert.equal(result.status, 200);
  assert.equal(requestedLimit, SITEMAP_MAX_PROFILES);
  assert.equal(peak, SITEMAP_READ_CONCURRENCY);
  assert.equal((result.body.match(/<loc>/g) ?? []).length, count);
});

test("a pinned key survives a flood of retained 200s, stays fresh for its own ttl, and is served stale past the budget", async () => {
  let clock = 0;
  const loads = {s: 0, other: 0};
  const cache = createTtlCache<string>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 500, windowMs: 60_000, retain: () => true,
    pin: (key) => key === "s", pinnedTtlMs: 300_000, now: () => clock,
  });
  const load = (key: string) => () => {
    if (key === "s") loads.s += 1; else loads.other += 1;
    return Promise.resolve(`${key}@${clock}`);
  };
  assert.equal(await cache.get("s", load("s")), "s@0");
  for (let i = 0; i < 100; i += 1) await cache.get(`p${i}`, load("p"));
  assert.equal(loads.other, 100);
  assert.equal(await cache.get("s", load("s")), "s@0");
  clock = 200_000;
  assert.equal(await cache.get("s", load("s")), "s@0");
  assert.equal(loads.s, 1);
  clock = 300_001;
  assert.equal(await cache.get("s", load("s")), "s@300001");
  assert.equal(loads.s, 2);
  // Budget exhausted in a later window: served stale within the allowance.
  clock = 660_000;
  for (let i = 0; i < 500; i += 1) await cache.get(`q${i}`, load("q"));
  assert.equal(cache.get("q-extra", load("q")), MISS_BUDGET_EXHAUSTED);
  assert.equal(await cache.get("s", load("s")), "s@300001");
  // Past the pinned allowance (300 s fresh + 240 s stale) in a window whose
  // budget is spent again, the pinned key is refused like any other.
  clock = 900_002;
  for (let i = 0; i < 500; i += 1) await cache.get(`r${i}`, load("r"));
  assert.equal(cache.get("s", load("s")), MISS_BUDGET_EXHAUSTED);
});

test("a public profile with a malformed discovery marker renders unlisted instead of failing", async () => {
  const result = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace"},
    repository({profiles: {"ada-lovelace": storedProfile()}, discoveries: {"ada-lovelace": {uid: 42}}}),
    shell,
  );
  assert.equal(result.status, 200);
  assert.match(result.body, /name="robots" content="noindex/);
});

test("sitemap stops scanning past its time budget and serves what it has", async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const count = SITEMAP_READ_CONCURRENCY * 4;
  const discoveries = Object.fromEntries(
    Array.from({length: count}, (_, i) => [`user-${String(i).padStart(4, "0")}`, {...marker, uid: `u${i}`}]),
  );
  let reads = 0;
  const slow = {
    getProfile: async (username: string) => {
      reads += 1;
      // Each batch of reads pushes the clock forward; the third batch crosses the budget.
      if (reads % SITEMAP_READ_CONCURRENCY === 0) clock += SITEMAP_SCAN_BUDGET_MS / 2 + 1;
      return storedProfile({uid: `u${username.slice(5).replace(/^0+/, "") || "0"}`});
    },
    getDiscovery: async () => null,
    listDiscoveries: async (limit: number) => Object.entries(discoveries).slice(0, limit).map(([id, value]) => ({id, value})),
  };
  const result = await resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, slow, shell);
  assert.equal(result.status, 200);
  assert.equal(result.partial, true);
  assert.equal(reads, SITEMAP_READ_CONCURRENCY * 2);
  assert.equal((result.body.match(/<loc>/g) ?? []).length, SITEMAP_READ_CONCURRENCY * 2);
  // A cut-short sitemap is held for its own short interval, not the hour:
  // no rescan a minute later, a rescan after five.
  const cache = createTtlCache<PublicWebResponse>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 10, windowMs: 60_000,
    retain: (r) => r.status === 200 && r.partial !== true,
    pin: (key) => key === "/sitemap.xml", pinnedTtlMs: 3_600_000, pinnedDegradedTtlMs: 300_000,
    now: () => clock,
  });
  await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, slow, shell, cache);
  const readsAfterFirst = reads;
  clock += 61_000;
  await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, slow, shell, cache);
  assert.equal(reads, readsAfterFirst);
  clock += 300_000;
  await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, slow, shell, cache);
  assert.ok(reads > readsAfterFirst);
  const complete = await resolvePublicWebRequest(
    {method: "GET", path: "/sitemap.xml"}, repository({profiles: {"ada-lovelace": storedProfile()}, discoveries: {"ada-lovelace": marker}}), shell,
  );
  assert.equal(complete.partial, undefined);
});

test("a degraded load never displaces a fresh pinned value and is served stale past the budget", async () => {
  let clock = 0;
  let next = "complete";
  const loads: number[] = [];
  const cache = createTtlCache<string>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 3, windowMs: 60_000,
    retain: (value) => value === "complete",
    pin: (key) => key === "s", pinnedTtlMs: 3_600_000, pinnedDegradedTtlMs: 300_000,
    now: () => clock,
  });
  const load = () => { loads.push(clock); return Promise.resolve(next); };
  assert.equal(await cache.get("s", load), "complete");
  // Past the hour the complete value expires; a partial scan replaces it
  // but is served for only five minutes before the next attempt.
  clock = 3_600_001; next = "partial";
  assert.equal(await cache.get("s", load), "partial");
  clock += 200_000;
  assert.equal(await cache.get("s", load), "partial");
  assert.equal(loads.length, 2);
  clock += 100_001; next = "complete";
  assert.equal(await cache.get("s", load), "complete");
  // A partial scan while a fresh complete one is held: the caller gets the
  // partial body, the memo keeps the complete one.
  clock += 3_600_001; // complete expired -> reload as partial? no: force a partial while fresh
  next = "complete"; await cache.get("s", load);
  clock += 10_000; next = "partial";
  // Simulate a forced reload by exhausting nothing: the pinned entry is fresh, so no load happens.
  assert.equal(await cache.get("s", load), "complete");
  // Budget exhausted in a later window: a degraded pinned value is still served stale.
  clock += 3_600_001; next = "partial";
  assert.equal(await cache.get("s", load), "partial");
  clock += 60_000;
  for (let i = 0; i < 3; i += 1) await cache.get(`q${i}`, () => Promise.resolve("complete"));
  assert.equal(cache.get("q-extra", () => Promise.resolve("complete")), MISS_BUDGET_EXHAUSTED);
  clock += 250_000;
  assert.equal(await cache.get("s", load), "partial");
});

test("profile JSON is never indexable and rejects a fractional year like the client does", async () => {
  const ok = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace.json"},
    repository({profiles: {"ada-lovelace": storedProfile()}, discoveries: {"ada-lovelace": marker}}),
    shell,
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["X-Robots-Tag"], "noindex");
  const missing = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/nobody.json"}, repository(), shell,
  );
  assert.equal(missing.headers["X-Robots-Tag"], "noindex");
  // Decoder parity with src/lib/firebase/decoders.ts: a value the client
  // rejects must not be served as a 200, or every signed-in viewer's
  // browser reports the stranger's defect as its own.
  const fractional = await resolvePublicWebRequest(
    {method: "GET", path: "/profiles/ada-lovelace.json"},
    repository({profiles: {"ada-lovelace": storedProfile({years: [{year: 2024.5, count: 1, hours: 1, pages: 1}]})}}),
    shell,
  );
  assert.equal(fractional.status, 404);
});

test("memoised responses carry a gzip copy that is served only to callers who accept it", async () => {
  const cache = createTtlCache<PublicWebResponse>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 10, windowMs: 60_000, retain: (r) => r.status === 200,
  });
  // A profile with a real reading history: the fixture's one-day body is
  // under the 1 KB compression floor.
  const days = Array.from({length: 200}, (_, i) => ({
    day: `2025-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
    pagesRead: 10 + i, timeRead: 20 + i, sessions: 1,
  }));
  const repo = repository({profiles: {"ada-lovelace": storedProfile({days})}, discoveries: {"ada-lovelace": marker}});
  const plain = await cachedPublicWebResponse(
    {method: "GET", path: "/profiles/ada-lovelace.json"}, repo, shell, cache,
  );
  assert.ok(plain.gzipped instanceof Buffer);
  const asPlain = encodeResponse({method: "GET", path: "/profiles/ada-lovelace.json"}, plain);
  assert.equal(asPlain.headers["Content-Encoding"], undefined);
  assert.equal(asPlain.headers["Vary"], "Accept-Encoding");
  assert.equal(asPlain.payload, plain.body);
  const asGzip = encodeResponse({method: "GET", path: "/profiles/ada-lovelace.json", acceptsGzip: true}, plain);
  assert.equal(asGzip.headers["Content-Encoding"], "gzip");
  assert.equal(gunzipSync(asGzip.payload).toString("utf8"), plain.body);
  assert.ok(asGzip.payload.length < plain.body.length / 3);
  const head = encodeResponse({method: "HEAD", path: "/profiles/ada-lovelace.json", acceptsGzip: true}, plain);
  assert.equal(head.payload, "");
  assert.equal(head.headers["Content-Encoding"], undefined);
  // Tiny bodies (the JSON 404) are not compressed and carry no Vary.
  const missing = await cachedPublicWebResponse(
    {method: "GET", path: "/profiles/nobody.json", acceptsGzip: true}, repo, shell, cache,
  );
  assert.equal(missing.gzipped, undefined);
  assert.equal(encodeResponse({method: "GET", path: "/profiles/nobody.json", acceptsGzip: true}, missing).headers["Vary"], undefined);
});

// cloudflare/worker.ts sends ?release=<key>; the echo is what lets
// `npm run release:verify` see which key an edge-cached response was
// rendered for (release-check.ts).
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("the release echo takes exactly one short lowercase key from the query and nothing else", () => {
  assert.equal(RELEASE_PARAMETER, "release");
  assert.equal(RENDERED_FOR_RELEASE_HEADER, "X-Rendered-For-Release");
  // Every key the worker sends: final, staged, and the source placeholder.
  assert.equal(requestedRelease(`/profiles/ada-lovelace?release=${COMMIT}`), COMMIT);
  assert.equal(requestedRelease(`/sitemap.xml?release=${COMMIT}-staged`), `${COMMIT}-staged`);
  assert.equal(requestedRelease("/profiles/ada-lovelace.json?release=unreleased"), "unreleased");
  assert.equal(requestedRelease(`/profiles/ada-lovelace?other=1&release=${"a".repeat(64)}`), "a".repeat(64));
  for (const url of [
    "/profiles/ada-lovelace",
    "/profiles/ada-lovelace?",
    "/profiles/ada-lovelace?other=1",
    "/profiles/ada-lovelace?release=",
    "/profiles/ada-lovelace?release",
    `/profiles/ada-lovelace?release=${COMMIT}&release=${COMMIT}`,
    `/profiles/ada-lovelace?release=${COMMIT}&release=other`,
    `/profiles/ada-lovelace?release=${"a".repeat(65)}`,
    `/profiles/ada-lovelace?release=${COMMIT.toUpperCase()}`,
    "/profiles/ada-lovelace?release=a%0D%0ASet-Cookie:%20x=1",
    "/profiles/ada-lovelace?release=a%0Ab",
    "/profiles/ada-lovelace?release=a+b",
    "/profiles/ada-lovelace?release=a%20b",
    "/profiles/ada-lovelace?release=a/b",
    "/profiles/ada-lovelace?release=a_b",
    "/profiles/ada-lovelace?release=a.b",
    "/profiles/ada-lovelace?release=%C3%A6",
    "/profiles/ada-lovelace?Release=abc",
  ]) {
    assert.equal(requestedRelease(url), undefined, url);
  }
});

test("every response shape echoes the requested release and is otherwise unchanged", async () => {
  const cache = createTtlCache<PublicWebResponse>({
    ttlMs: 60_000, staleTtlMs: 300_000, maxEntries: 10, maxTransientEntries: 10,
    maxMissesPerWindow: 10, windowMs: 60_000, retain: (r) => r.status === 200,
  });
  let reads = 0;
  const base = repository({profiles: {"ada-lovelace": storedProfile()}, discoveries: {"ada-lovelace": marker}});
  const repo: PublicWebRepository = {
    ...base,
    getProfile: async (username: string) => {
      reads += 1;
      return base.getProfile(username);
    },
  };
  for (const path of ["/profiles/ada-lovelace", "/profiles/ada-lovelace.json", "/profiles/nobody", "/sitemap.xml"]) {
    for (const method of ["GET", "HEAD", "POST"]) {
      const unkeyed = {method, path, acceptsGzip: true};
      const keyed = {...unkeyed, release: `${COMMIT}-staged`};
      const response = await cachedPublicWebResponse(keyed, repo, shell, cache);
      const plain = encodeResponse(unkeyed, response);
      const echoed = encodeResponse(keyed, response);
      assert.equal(plain.headers[RENDERED_FOR_RELEASE_HEADER], undefined, `${method} ${path}`);
      assert.equal(echoed.headers[RENDERED_FOR_RELEASE_HEADER], `${COMMIT}-staged`, `${method} ${path}`);
      const {[RENDERED_FOR_RELEASE_HEADER]: _echo, ...rest} = echoed.headers;
      assert.deepEqual(rest, plain.headers, `${method} ${path}`);
      assert.equal(echoed.status, plain.status);
      assert.deepEqual(echoed.payload, plain.payload);
    }
  }
  // The memo is keyed by path alone: another key is the same response and
  // costs no further read.
  const readsBefore = reads;
  const other = await cachedPublicWebResponse(
    {method: "GET", path: "/profiles/ada-lovelace", release: COMMIT}, repo, shell, cache,
  );
  assert.equal(reads, readsBefore);
  assert.equal(encodeResponse({method: "GET", path: "/profiles/ada-lovelace", release: COMMIT}, other)
    .headers[RENDERED_FOR_RELEASE_HEADER], COMMIT);
});

// The deployed handler's body, end to end, on a route that reads nothing.
async function serve(url: string): Promise<{status: number; headers: Record<string, string>; body: string}> {
  const headers: Record<string, string> = {};
  const sent = {status: 0, headers, body: ""};
  await servePublicWeb(
    {method: "GET", url, path: url.split("?")[0], header: () => undefined},
    {
      status: (code) => { sent.status = code; },
      set: (name, value) => { headers[name] = value; },
      send: (payload) => { sent.body = payload.toString(); },
    },
  );
  return sent;
}

test("the handler echoes the worker's release from the request URL, and only a valid one", async () => {
  const keyed = await serve(`/not-a-profile?release=${COMMIT}`);
  assert.equal(keyed.status, 404);
  assert.equal(keyed.headers[RENDERED_FOR_RELEASE_HEADER], COMMIT);
  assert.equal(keyed.headers["Cache-Control"], "public, max-age=60, s-maxage=300");
  const plain = await serve("/not-a-profile");
  assert.equal(plain.headers[RENDERED_FOR_RELEASE_HEADER], undefined);
  assert.deepEqual({...keyed.headers, [RENDERED_FOR_RELEASE_HEADER]: undefined}, {...plain.headers, [RENDERED_FOR_RELEASE_HEADER]: undefined});
  assert.equal(keyed.body, plain.body);
  const injected = await serve("/not-a-profile?release=a%0D%0ASet-Cookie:%20x=1");
  assert.equal(injected.headers[RENDERED_FOR_RELEASE_HEADER], undefined);
  assert.equal(injected.headers["Set-Cookie"], undefined);
});

test("sitemap renderer is deterministic and XML-safe", () => {
  const sitemap = renderSitemap([
    {username: "z-reader", updatedAt: new Date("2026-08-25T00:00:00.000Z")},
    {username: "a-reader", updatedAt: new Date("2026-08-24T00:00:00.000Z")},
  ]);
  assert.ok(sitemap.indexOf("a-reader") < sitemap.indexOf("z-reader"));
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
});

// The production cache options with an injected clock, so these tests
// cannot drift from what the deployed instance runs.
function sitemapCache(now: () => number): TtlCache {
  return createTtlCache({...RESPONSE_CACHE_OPTIONS, now});
}

test("a sitemap scan that fails resolves as a memoised 503 instead of rescanning on every request", async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const count = SITEMAP_READ_CONCURRENCY * 4;
  const discoveries = Object.fromEntries(
    Array.from({length: count}, (_, i) => [`user-${String(i).padStart(4, "0")}`, {...marker, uid: `u${i}`}]),
  );
  let reads = 0;
  let scans = 0;
  let failing = true;
  const faulty = {
    getProfile: async (username: string) => {
      reads += 1;
      if (failing && reads % (SITEMAP_READ_CONCURRENCY * 2) === 0) throw new Error("UNAVAILABLE");
      return storedProfile({uid: `u${username.slice(5).replace(/^0+/, "") || "0"}`});
    },
    getDiscovery: async () => null,
    listDiscoveries: async (limit: number) => {
      scans += 1;
      return Object.entries(discoveries).slice(0, limit).map(([id, value]) => ({id, value}));
    },
  };
  const failed = await resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, faulty, shell);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers["Cache-Control"], "no-store");
  assert.equal(failed.headers["Retry-After"], "300");
  assert.equal(failed.partial, undefined);

  // Through the cache: 40 requests in the same minute cost one scan, and
  // the fault is retried after the degraded interval, not before.
  const cache = sitemapCache(() => clock);
  scans = 0;
  for (let i = 0; i < 40; i += 1) {
    const response = await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, faulty, shell, cache);
    assert.equal(response.status, 503);
    clock += 1_000;
  }
  assert.equal(scans, 1);
  clock += 300_000;
  assert.equal((await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, faulty, shell, cache)).status, 503);
  assert.equal(scans, 2);
  // Once Firestore answers again the next retry publishes a complete sitemap and pins it.
  failing = false;
  clock += 300_000;
  const recovered = await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, faulty, shell, cache);
  assert.equal(recovered.status, 200);
  assert.equal((recovered.body.match(/<loc>/g) ?? []).length, count);
  assert.equal(scans, 3);
  clock += 1_800_000;
  await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, faulty, shell, cache);
  assert.equal(scans, 3);
});

test("a marker list that never answers is cut off at the scan deadline as a 503", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const hung = {
    getProfile: async () => storedProfile(),
    getDiscovery: async () => null,
    listDiscoveries: () => new Promise<Array<{id: string; value: unknown}>>(() => {}),
  };
  const pending = resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, hung, shell);
  t.mock.timers.tick(SITEMAP_SCAN_DEADLINE_MS);
  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal(result.headers["Cache-Control"], "no-store");
});

test("a scan cut short before its first batch is refused, never published as an empty sitemap", async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const slowList = {
    getProfile: async () => storedProfile(),
    getDiscovery: async () => null,
    listDiscoveries: async () => {
      clock += SITEMAP_SCAN_BUDGET_MS + 1;
      return [{id: "ada-lovelace", value: marker}];
    },
  };
  const result = await resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, slowList, shell);
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.body, /<urlset/);
  // A complete sitemap that has expired is replaced by the refusal for the
  // degraded interval only, then rescanned.
  const cache = sitemapCache(() => clock);
  let mode = "ok";
  const flaky = {
    ...slowList,
    listDiscoveries: async () => {
      if (mode === "slow") clock += SITEMAP_SCAN_BUDGET_MS + 1;
      return [{id: "ada-lovelace", value: marker}];
    },
  };
  assert.equal((await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, flaky, shell, cache)).status, 200);
  mode = "slow";
  clock += 3_600_001;
  assert.equal((await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, flaky, shell, cache)).status, 503);
  mode = "ok";
  clock += 60_000;
  assert.equal((await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, flaky, shell, cache)).status, 503);
  clock += 300_000;
  assert.equal((await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, flaky, shell, cache)).status, 200);
});

test("gzip negotiation honours q-values and the wildcard", () => {
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip("gzip, deflate, br"), true);
  assert.equal(acceptsGzip("GZIP"), true);
  assert.equal(acceptsGzip("x-gzip"), true);
  assert.equal(acceptsGzip("identity, gzip;q=0.5"), true);
  assert.equal(acceptsGzip("gzip;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=0, identity"), false);
  assert.equal(acceptsGzip("gzip; q=0.000"), false);
  assert.equal(acceptsGzip("deflate"), false);
  assert.equal(acceptsGzip("br, *"), true);
  assert.equal(acceptsGzip("*;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=0, *"), false);
  assert.equal(acceptsGzip("gzip;q=abc"), false);
  assert.equal(acceptsGzip(""), false);
  assert.equal(acceptsGzip(undefined), false);
  assert.equal(acceptsGzip("notgzip"), false);
  assert.equal(acceptsGzip("br;fallback=gzip"), false);
  // Duplicates: the lowest weight wins regardless of order.
  assert.equal(acceptsGzip("gzip;q=0, gzip"), false);
  assert.equal(acceptsGzip("gzip, gzip;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=0.5, x-gzip"), true);
  assert.equal(acceptsGzip("*, gzip;q=0"), false);
  assert.equal(acceptsGzip("*;q=0, gzip"), true);
  assert.equal(acceptsGzip("GZIP;Q=0"), false);
  assert.equal(acceptsGzip("gzip ; q = 0"), false);
  assert.equal(acceptsGzip("gzip;foo=bar"), true);
  assert.equal(acceptsGzip("gzip;q=-1"), false);
  assert.equal(acceptsGzip("gzip;q=Infinity"), false);
  // Total over hostile input: never throws, always a boolean.
  for (const hostile of ["a" + ";".repeat(16_000), ",".repeat(16_000), "gzip;q=" + "9".repeat(4_000), "\u0000\u00ff;q=0", ";;;===,,,"]) {
    assert.equal(typeof acceptsGzip(hostile), "boolean");
  }
});

test("a batch in flight at the deadline is given up but the entries already read are kept", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const count = SITEMAP_READ_CONCURRENCY * 4;
  const discoveries = Object.fromEntries(
    Array.from({length: count}, (_, i) => [`user-${String(i).padStart(4, "0")}`, {...marker, uid: `u${i}`}]),
  );
  let reads = 0;
  const holds: Array<() => void> = [];
  const stalling = {
    getProfile: (username: string): Promise<unknown> => {
      reads += 1;
      const value = storedProfile({uid: `u${username.slice(5).replace(/^0+/, "") || "0"}`});
      // The first batch answers; the second hangs until released.
      if (reads <= SITEMAP_READ_CONCURRENCY) return Promise.resolve(value);
      return new Promise((resolve) => holds.push(() => resolve(value)));
    },
    getDiscovery: async () => null,
    listDiscoveries: async (limit: number) => Object.entries(discoveries).slice(0, limit).map(([id, value]) => ({id, value})),
  };
  const pending = resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, stalling, shell);
  // Let the first batch settle and the second start before the deadline fires.
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, SITEMAP_READ_CONCURRENCY * 2);
  t.mock.timers.tick(SITEMAP_SCAN_DEADLINE_MS);
  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.partial, true);
  assert.equal((result.body.match(/<loc>/g) ?? []).length, SITEMAP_READ_CONCURRENCY);
  // No third batch was started after the deadline.
  assert.equal(reads, SITEMAP_READ_CONCURRENCY * 2);
  for (const release of holds) release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, SITEMAP_READ_CONCURRENCY * 2);
});

test("a failure after the scan is memoised like a failed scan, never rescanned per request", async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const renderer: typeof import("../src/publicProfileRenderer") = require("../lib/functions/src/publicProfileRenderer");
  t.mock.method(renderer, "renderSitemap", () => { throw new Error("render exploded"); });
  let scans = 0;
  const repo = {
    getProfile: async () => storedProfile(),
    getDiscovery: async () => null,
    listDiscoveries: async () => { scans += 1; return [{id: "ada-lovelace", value: marker}]; },
  };
  const cache = sitemapCache(() => clock);
  for (let i = 0; i < 20; i += 1) {
    const response = await cachedPublicWebResponse({method: "GET", path: "/sitemap.xml"}, repo, shell, cache);
    assert.equal(response.status, 503);
    assert.equal(response.headers["Cache-Control"], "no-store");
    clock += 1_000;
  }
  assert.equal(scans, 1);
});

// Account deletion tombstones the profile in place (SEC-006): the document
// stays, with its public flag, plus deletedAt. To a stranger it must be
// exactly a missing profile — the same 404 on the page and the JSON twin,
// no sitemap row, and no "malformed" skip logged for it.
test("a tombstoned profile is a 404 and leaves the sitemap without a skip", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(logger, "warn", (event: unknown, detail: unknown) => warnings.push([event, detail]));
  const tombstone = Timestamp.fromDate(new Date("2026-08-29T20:00:00.000Z"));
  const store = repository({
    profiles: {
      "ada-lovelace": storedProfile(),
      "gone-reader": storedProfile({uid: "gone", deletedAt: tombstone}),
    },
    discoveries: {"ada-lovelace": marker, "gone-reader": {...marker, uid: "gone"}},
  });

  const page = await resolvePublicWebRequest({method: "GET", path: "/profiles/gone-reader"}, store, shell);
  assert.equal(page.status, 404);
  const missing = await resolvePublicWebRequest({method: "GET", path: "/profiles/never-existed"}, store, shell);
  assert.equal(page.body, missing.body);
  assert.deepEqual(page.headers, missing.headers);
  const json = await resolvePublicWebRequest({method: "GET", path: "/profiles/gone-reader.json"}, store, shell);
  assert.equal(json.status, 404);

  const sitemap = await resolvePublicWebRequest({method: "GET", path: "/sitemap.xml"}, store, shell);
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.body, /profiles\/ada-lovelace/);
  assert.doesNotMatch(sitemap.body, /gone-reader/);
  assert.deepEqual(warnings, []);
});

test("stalled refresh expires without releasing its underlying slot or publishing late data", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let now = 0;
  let release!: (value: number) => void;
  const limits = {loadTimeoutMs: () => 100, failureCooldownMs: 50, maxInflight: 1};
  const cache = createTtlCache<number>({ttlMs: 10, staleTtlMs: 500, maxEntries: 2,
    maxTransientEntries: 2, maxMissesPerWindow: 20, windowMs: 1000, now: () => now, ...limits});
  const pending = cache.get("profile", () => new Promise<number>((resolve) => {release = resolve;}));
  assert.notEqual(pending, MISS_BUDGET_EXHAUSTED);
  let outcome = "pending";
  void Promise.resolve(pending).then(() => {outcome = "success";}, () => {outcome = "expired";});
  await new Promise(setImmediate);
  now = 101;
  t.mock.timers.tick(101);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(outcome, "expired");
  assert.equal(cache.get("other", async () => 2), MISS_BUDGET_EXHAUSTED);
  now = 200;
  let extra = 0;
  await assert.rejects(Promise.resolve(cache.get("profile", async () => {extra++; return 2;})));
  assert.equal(extra, 0);
  release(1);
  await new Promise(setImmediate);
  assert.equal(await cache.get("profile", async () => 3), 3, "late result must not become fresh");
});

test("retryable read failure cools down then a single new refresh recovers", async () => {
  let now = 0;
  let reads = 0;
  const limits = {loadTimeoutMs: () => 100, failureCooldownMs: 50, maxInflight: 2};
  const cache = createTtlCache<number>({ttlMs: 10, staleTtlMs: 100, maxEntries: 2,
    maxTransientEntries: 2, maxMissesPerWindow: 20, windowMs: 1000, now: () => now, ...limits});
  const fail = async (): Promise<number> => {reads++; throw Object.assign(new Error("offline"), {code: 14});};
  await assert.rejects(Promise.resolve(cache.get("profile", fail)));
  await assert.rejects(Promise.resolve(cache.get("profile", fail)));
  assert.equal(reads, 1);
  now = 51;
  assert.equal(await cache.get("profile", async () => {reads++; return 7;}), 7);
  assert.equal(reads, 2);
});

test("retryable profile failures become uncached 503s with an empty HEAD body", async () => {
  const repo = repository();
  repo.getProfile = async () => {throw Object.assign(new Error("unavailable"), {code: 14});};
  const cache = createTtlCache<PublicWebResponse>(RESPONSE_CACHE_OPTIONS);
  const response = await cachedPublicWebResponse({method: "HEAD", path: "/profiles/ada"}, repo, shell, cache);
  assert.equal(response.status, 503);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.equal(response.body, "");
});

test("diagnostic observer failures cannot strand cache loads, deadlines or capacity", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let reads = 0;
  const cache = createTtlCache<number>({ttlMs: 60_000, staleTtlMs: 120_000, maxEntries: 2, maxTransientEntries: 2,
    maxMissesPerWindow: 20, windowMs: 1000, maxInflight: 1, loadTimeoutMs: () => 100,
    observe: () => {throw new Error("diagnostic sink unavailable");}});
  assert.equal(await cache.get("normal", async () => {reads++; return 1;}), 1);
  assert.equal(await cache.get("normal", async () => {reads++; return 2;}), 1);
  assert.equal(reads, 1);
  let release!: (value: number) => void;
  const pending = cache.get("stall", () => new Promise<number>(resolve => {release = resolve;}));
  const rejected = assert.rejects(Promise.resolve(pending));
  await new Promise(setImmediate);
  t.mock.timers.tick(101);
  await rejected;
  release(3);
  await new Promise(setImmediate);
  assert.equal(await cache.get("recovery", async () => 4), 4);
});

test("an expired profile lookup issues no read after the deadline and aborts the ones it started", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let release!: (value: unknown) => void;
  const signals: (AbortSignal | undefined)[] = [];
  const repo = repository();
  repo.getProfile = (_username, signal) => {
    signals.push(signal);
    return new Promise((resolve) => {release = resolve;});
  };
  repo.getDiscovery = async (_username, signal) => {signals.push(signal); return marker;};
  const cache = createTtlCache<PublicWebResponse>({...RESPONSE_CACHE_OPTIONS, observe: undefined, loadTimeoutMs: () => 20});
  const pending = cachedPublicWebResponse({method: "GET", path: "/profiles/ada"}, repo, shell, cache);
  await new Promise(setImmediate);
  t.mock.timers.tick(21);
  assert.equal((await pending).status, 503);
  release(storedProfile());
  await new Promise(setImmediate);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal?.aborted === true));
});

test("failure cooldown records are bounded and do not swallow programming errors", async () => {
  let attempts = 0;
  const cache = createTtlCache<number>({ttlMs: 10, staleTtlMs: 100, maxEntries: 1,
    maxTransientEntries: 2, maxMissesPerWindow: 10, windowMs: 1000, failureCooldownMs: 1000});
  const fail = async (): Promise<number> => {attempts++; throw Object.assign(new Error("unavailable"), {code: 14});};
  for (const key of ["one", "two", "three", "one"]) await assert.rejects(Promise.resolve(cache.get(key, fail)));
  assert.equal(attempts, 4, "oldest failed key is evicted");
  const bug = new Error("programming error");
  await assert.rejects(Promise.resolve(cache.get("bug", async () => {throw bug;})), (error) => error === bug);
  assert.equal(await cache.get("bug", async () => 5), 5);
});

test("capacity rejection sends an empty uncached HEAD response", async () => {
  const cache = createTtlCache<PublicWebResponse>({...RESPONSE_CACHE_OPTIONS, observe: undefined, maxInflight: 0});
  const response = await cachedPublicWebResponse({method: "HEAD", path: "/profiles/ada"}, repository(), shell, cache);
  assert.equal(response.status, 503);
  assert.equal(response.body, "");
  assert.equal(response.headers["Cache-Control"], "no-store");
});

test("cache hits are not logged; misses, refusals and failures still are", async (t) => {
  const lines: unknown[][] = [];
  t.mock.method(logger, "info", (...args: unknown[]) => lines.push(args));
  assert.equal(RESPONSE_CACHE_OPTIONS.observe, logCacheEvent);
  let clock = 0;
  const cache = createTtlCache<string>({
    ttlMs: 100, staleTtlMs: 1000, maxEntries: 4, maxTransientEntries: 4, maxMissesPerWindow: 2, windowMs: 10_000,
    now: () => clock, failureCooldownMs: 50, observe: logCacheEvent,
  });
  assert.equal(await cache.get("a", async () => "A"), "A");
  for (let hit = 0; hit < 5; hit += 1) assert.equal(await cache.get("a", async () => "unused"), "A");
  await assert.rejects(Promise.resolve(cache.get("b", async () => {throw Object.assign(new Error("down"), {code: 14});})));
  await assert.rejects(Promise.resolve(cache.get("b", async () => "unused")));
  assert.equal(cache.get("c", async () => "C"), MISS_BUDGET_EXHAUSTED);
  assert.deepEqual(lines.map(([event, fields]) => [event, (fields as {outcome: string}).outcome]), [
    ["publicweb.cache", "loaded"],
    ["publicweb.cache", "unavailable"],
    ["publicweb.cache", "cooldown"],
    ["publicweb.cache", "miss-budget"],
  ]);
  for (const [, fields] of lines) {
    assert.equal(typeof (fields as {coldStart?: unknown}).coldStart, "boolean");
  }
});
