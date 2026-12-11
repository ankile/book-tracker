require("./setup.cts");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {test}: typeof import("node:test") = require("node:test");
const {generateKeyPairSync, verify}: typeof import("node:crypto") = require("node:crypto");
const {Timestamp}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");
const protocol: typeof import("../src/liveActivityProtocol") = require("../lib/liveActivityProtocol");
const apns: typeof import("../src/liveActivityApns") = require("../lib/liveActivityApns");

const TIMER = "11111111-1111-4111-8111-111111111111";
const OPERATION = "22222222-2222-4222-8222-222222222222";
const QUEUE = "33333333-3333-4333-8333-333333333333";
const DEVICE = "44444444-4444-4444-8444-444444444444";
const START = "2026-12-10T08:00:00.000Z";

function v2Timer(state: string) {
  const remote = state === "remote" || state === "stopping" ?
    {provider: "threeggle", entryKey: "entry-1"} :
    null;
  return {
    version: 2,
    timerId: TIMER,
    operationId: OPERATION,
    connection: {
      provider: "threeggle",
      revision: "revision-a",
      serviceId: "service",
      accountId: "account",
      projectId: "reading",
    },
    state,
    start: START,
    claimedAt: Date.parse(START),
    remote,
    queueId: state === "stopping" ? QUEUE : null,
    errorCode: state === "outcome-unknown" ? "timeout" : null,
  };
}

test("shownTimerId shows only active v2 local, starting and remote timers", () => {
  const claimedAt = Timestamp.fromMillis(Date.parse(START));
  const v1 = {version: 1, bookId: "book", start: START};
  const v1Claims = [
    {version: 1, state: "idle", cleared: null},
    {...v1, state: "local", operationId: OPERATION},
    {...v1, state: "remote", entryId: 7},
    {...v1, state: "starting", operationId: OPERATION, claimedAt},
    {...v1, state: "outcome-unknown", operationId: OPERATION, claimedAt, error: "x"},
    {...v1, state: "stopping", entryId: 7, queueId: "queue"},
  ];
  for (const claim of v1Claims) assert.equal(protocol.shownTimerId(claim), null, `v1 ${claim.state}`);
  assert.equal(protocol.shownTimerId(undefined), null, "deleted claim");
  assert.equal(protocol.shownTimerId({version: 2, state: "idle", cleared: null}), null);
  assert.equal(protocol.shownTimerId({
    version: 2,
    state: "idle",
    cleared: {bookId: "book", timerId: TIMER, operationId: OPERATION},
  }), null);
  const expected: Record<string, string | null> = {
    "local": TIMER,
    "starting": TIMER,
    "remote": TIMER,
    "stopping": null,
    "outcome-unknown": null,
  };
  for (const [state, shown] of Object.entries(expected)) {
    assert.equal(
      protocol.shownTimerId({version: 2, state: "active", bookId: "book", timer: v2Timer(state)}),
      shown,
      `v2 ${state}`,
    );
  }
  // Not a claim at all is a broken assumption, never "nothing shown".
  assert.throws(() => protocol.shownTimerId({version: 3, state: "active"}));
  assert.throws(() => protocol.shownTimerId({version: 2, state: "active", bookId: "book", timer: {}}));
});

test("timerEnded is true only once the claim says that timer is over", () => {
  const OTHER = "55555555-5555-4555-8555-555555555555";
  const active = (state: string, timerId = TIMER) =>
    ({version: 2, state: "active", bookId: "book", timer: {...v2Timer(state), timerId}});
  const idle = (timerId: string | null) => ({
    version: 2,
    state: "idle",
    cleared: timerId === null ? null : {bookId: "book", timerId, operationId: OPERATION},
  });
  // Not seen yet: the phone reports its own start before the write lands.
  assert.equal(protocol.timerEnded(undefined, TIMER), false, "no claim");
  assert.equal(protocol.timerEnded(idle(null), TIMER), false, "idle, nothing cleared");
  assert.equal(protocol.timerEnded(idle(OTHER), TIMER), false, "idle, another timer cleared");
  assert.equal(protocol.timerEnded({version: 1, state: "idle", cleared: null}, TIMER), false, "v1");
  for (const state of ["local", "starting", "remote"]) {
    assert.equal(protocol.timerEnded(active(state), TIMER), false, `shown ${state}`);
  }
  // Over: cleared, replaced, or no longer shown.
  assert.equal(protocol.timerEnded(idle(TIMER), TIMER), true, "cleared");
  assert.equal(protocol.timerEnded(active("local", OTHER), TIMER), true, "another timer runs");
  for (const state of ["stopping", "outcome-unknown"]) {
    assert.equal(protocol.timerEnded(active(state), TIMER), true, `not shown ${state}`);
  }
  assert.throws(() => protocol.timerEnded({version: 3}, TIMER));
});

test("start and end payloads match the contract field for field", () => {
  const nowMs = Date.parse("2026-12-10T09:30:15.999Z");
  const startedAtMs = Date.parse("2026-12-10T09:00:00.500Z");
  assert.deepEqual(protocol.startPayload({
    timerId: TIMER,
    bookId: "book-1",
    title: "Middlemarch",
    currentPage: 120,
    pageCount: 880,
    startedAtMs,
  }, nowMs), {
    aps: {
      "timestamp": 1796895015,
      "event": "start",
      "attributes-type": "ReadingActivityAttributes",
      "attributes": {
        timerId: TIMER,
        bookId: "book-1",
        title: "Middlemarch",
        currentPage: 120,
        pageCount: 880,
        startedAtMs,
      },
      "content-state": {phase: "running", stoppedAtMs: null},
      "stale-date": 1796922000,
      "alert": {title: "Middlemarch", body: "Reading timer started"},
      "input-push-token": 1,
    },
  });
  const stoppedAtMs = Date.parse("2026-12-10T09:30:00.250Z");
  assert.deepEqual(protocol.endPayload(stoppedAtMs, nowMs), {
    aps: {
      "timestamp": 1796895015,
      "event": "end",
      "content-state": {phase: "stopped", stoppedAtMs},
      "dismissal-date": 1796895015,
    },
  });
  assert.equal(apns.APNS_HOSTS.development, "api.sandbox.push.apple.com");
  assert.equal(apns.APNS_HOSTS.production, "api.push.apple.com");
  assert.equal(protocol.APNS_TOPIC, "com.ankile.booktracker.push-type.liveactivity");
});

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

test("the provider token is an ES256 JWT that verifies against its P-256 key and is reused for under an hour", () => {
  const {privateKey, publicKey} = generateKeyPairSync("ec", {namedCurve: "P-256"});
  const credentials = {
    key: privateKey.export({type: "pkcs8", format: "pem"}).toString(),
    keyId: "KEYID12345",
    teamId: "TEAMID1234",
  };
  const issuedMs = Date.parse("2026-12-10T09:00:00.000Z");
  const jwt = apns.signApnsJwt(credentials, issuedMs);
  const [header, claims, signature] = jwt.split(".");
  assert.deepEqual(decodeSegment(header), {alg: "ES256", kid: "KEYID12345"});
  assert.deepEqual(decodeSegment(claims), {iss: "TEAMID1234", iat: issuedMs / 1000});
  const raw = Buffer.from(signature, "base64url");
  // JOSE wants the raw 64-byte r||s, not DER.
  assert.equal(raw.length, 64);
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), {
    key: publicKey,
    dsaEncoding: "ieee-p1363",
  }, raw));
  const other = generateKeyPairSync("ec", {namedCurve: "P-256"}).publicKey;
  assert.equal(verify("sha256", Buffer.from(`${header}.${claims}`), {
    key: other,
    dsaEncoding: "ieee-p1363",
  }, raw), false);

  let now = issuedMs;
  const cached = apns.apnsJwtCache(() => now);
  const first = cached(credentials);
  now += apns.JWT_LIFETIME_MS - 1;
  assert.equal(cached(credentials), first, "reused inside the lifetime");
  now += 1;
  const second = cached(credentials);
  assert.notEqual(second, first, "re-signed once it is JWT_LIFETIME_MS old");
  assert.ok(apns.JWT_LIFETIME_MS < 60 * 60 * 1000);
  assert.equal((decodeSegment(second.split(".")[1]) as {iat: number}).iat, now / 1000);
});

const SECRET = "A".repeat(43);
const baseReport = {
  v: 1,
  uid: "AbCdEf0123456789AbCdEf012345",
  deviceId: DEVICE,
  secret: SECRET,
  environment: "production",
};

test("report bodies decode strictly", () => {
  assert.deepEqual(protocol.decodeLiveActivityReport(baseReport), {
    uid: baseReport.uid,
    deviceId: DEVICE,
    secret: SECRET,
    environment: "production",
    pushToStartToken: null,
    activities: [],
    ended: [],
    unregister: false,
  });
  assert.deepEqual(protocol.decodeLiveActivityReport({
    ...baseReport,
    environment: "development",
    pushToStartToken: "ab".repeat(80),
    activities: [{timerId: TIMER, updateToken: "cd".repeat(32)}, {timerId: OPERATION, updateToken: null}],
    ended: [QUEUE],
    unregister: true,
  }), {
    uid: baseReport.uid,
    deviceId: DEVICE,
    secret: SECRET,
    environment: "development",
    pushToStartToken: "ab".repeat(80),
    activities: [{timerId: TIMER, updateToken: "cd".repeat(32)}, {timerId: OPERATION, updateToken: null}],
    ended: [QUEUE],
    unregister: true,
  });
  const malformed: Array<[string, unknown]> = [
    ["not an object", "body"],
    ["array", [baseReport]],
    ["wrong version", {...baseReport, v: 2}],
    ["missing version", {...baseReport, v: undefined}],
    ["extra field", {...baseReport, extra: 1}],
    ["path in uid", {...baseReport, uid: "a/b"}],
    ["empty uid", {...baseReport, uid: ""}],
    ["device id not a uuid", {...baseReport, deviceId: "phone"}],
    ["short secret", {...baseReport, secret: "A".repeat(42)}],
    ["padded secret", {...baseReport, secret: `${"A".repeat(42)}=`}],
    ["unknown environment", {...baseReport, environment: "staging"}],
    ["missing environment", {...baseReport, environment: undefined}],
    ["non-hex push token", {...baseReport, pushToStartToken: "zz".repeat(32)}],
    ["null push token", {...baseReport, pushToStartToken: null}],
    ["activities not an array", {...baseReport, activities: {}}],
    ["activity extra field", {...baseReport, activities: [{timerId: TIMER, updateToken: null, x: 1}]}],
    ["activity missing token key", {...baseReport, activities: [{timerId: TIMER}]}],
    ["activity bad timer", {...baseReport, activities: [{timerId: "t", updateToken: null}]}],
    ["activity bad token", {...baseReport, activities: [{timerId: TIMER, updateToken: "nothex!"}]}],
    ["too many activities", {
      ...baseReport,
      activities: Array.from({length: 17}, (_, i) => ({
        timerId: `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`,
        updateToken: null,
      })),
    }],
    ["ended bad timer", {...baseReport, ended: ["t"]}],
    ["timer both shown and ended", {...baseReport, activities: [{timerId: TIMER, updateToken: null}], ended: [TIMER]}],
    ["timer reported twice", {
      ...baseReport,
      activities: [{timerId: TIMER, updateToken: null}, {timerId: TIMER, updateToken: null}],
    }],
    ["unregister false", {...baseReport, unregister: false}],
  ];
  for (const [label, body] of malformed) {
    assert.throws(() => protocol.decodeLiveActivityReport(body), {name: "DataDecodeError"}, label);
  }
  assert.deepEqual(protocol.decodeRegisterDeviceRequest({deviceId: DEVICE}), {deviceId: DEVICE});
  for (const body of [null, {}, {deviceId: "phone"}, {deviceId: DEVICE, extra: true}]) {
    assert.throws(() => protocol.decodeRegisterDeviceRequest(body), {name: "DataDecodeError"});
  }
});

test("a device secret matches only its own SHA-256", () => {
  const secret = protocol.newDeviceSecret();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(protocol.newDeviceSecret(), secret);
  const hash = protocol.hashDeviceSecret(secret);
  assert.equal(hash, require("node:crypto").createHash("sha256").update(secret).digest("hex"));
  assert.equal(protocol.deviceSecretMatches(secret, hash), true);
  assert.equal(protocol.deviceSecretMatches(`${secret.slice(0, 42)}B`, hash), false);
  assert.equal(protocol.deviceSecretMatches(protocol.newDeviceSecret(), hash), false);
  // A stored value that is not a digest is corruption, not a mismatch.
  assert.throws(() => protocol.deviceSecretMatches(secret, secret));
});

test("only 410 and 400 BadDeviceToken remove a token", () => {
  assert.equal(apns.deadToken({status: 410, reason: "Unregistered"}), true);
  assert.equal(apns.deadToken({status: 400, reason: "BadDeviceToken"}), true);
  assert.equal(apns.deadToken({status: 400, reason: "BadTopic"}), false);
  assert.equal(apns.deadToken({status: 403, reason: "InvalidProviderToken"}), false);
  assert.equal(apns.deadToken({status: 429, reason: "TooManyRequests"}), false);
  assert.equal(apns.deadToken({status: 200, reason: null}), false);
});

test("stored device records and books decode strictly", () => {
  const at = Timestamp.fromMillis(0);
  const device = {
    secretHash: "a".repeat(64),
    environment: null,
    pushToStartToken: null,
    activities: {[TIMER]: {updateToken: null, reportedAt: at}},
    createdAt: at,
    updatedAt: at,
  };
  assert.deepEqual(protocol.decodeDeviceRecord(device), device);
  assert.throws(() => protocol.decodeDeviceRecord({...device, extra: 1}));
  assert.throws(() => protocol.decodeDeviceRecord({...device, activities: {notauuid: {updateToken: null, reportedAt: at}}}));
  assert.deepEqual(
    protocol.decodeBookForActivity({title: "T", currentPage: 0, pageCount: 10, other: "kept out"}),
    {title: "T", currentPage: 0, pageCount: 10},
  );
  assert.throws(() => protocol.decodeBookForActivity({title: "T", currentPage: -1, pageCount: 10}));
  assert.throws(() => protocol.decodeBookForActivity({title: "", currentPage: 0, pageCount: 10}));
  assert.throws(() => protocol.decodeBookForActivity(undefined));
});
