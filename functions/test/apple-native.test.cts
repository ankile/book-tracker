require("./setup.cts");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {test}: typeof import("node:test") = require("node:test");
const {createHash, createHmac, generateKeyPairSync, sign}: typeof import("node:crypto") = require("node:crypto");
type JsonWebKey = import("node:crypto").JsonWebKey;
type KeyObject = import("node:crypto").KeyObject;
const apple: typeof import("../src/appleNative") = require("../lib/functions/src/appleNative");
const endpoint: typeof import("../src/appleAuth") = require("../lib/functions/src/appleAuth");
type AppleAccount = import("../src/appleNative").AppleAccount;
type AppleAccounts = import("../src/appleNative").AppleAccounts;
type AppleIdentity = import("../src/appleNative").AppleIdentity;

const KID = "apple-test-key";
const NOW_MS = Date.parse("2026-12-19T10:40:27.000Z");
const NOW = NOW_MS / 1000;
const RAW_NONCE = "0b6c7f6e-6f0e-4a55-9b1e-2f6f1a2d9c11";
const SUB = "001234.aabbccddeeff00112233445566778899.0123";

const apple1 = generateKeyPairSync("rsa", {modulusLength: 2048});
const stranger = generateKeyPairSync("rsa", {modulusLength: 2048});
const appleJwk: JsonWebKey = {...apple1.publicKey.export({format: "jwk"}), kid: KID, alg: "RS256", use: "sig"};
const keyFor = async (kid: string) => kid === KID ? appleJwk : null;

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: "https://appleid.apple.com",
    aud: "com.ankile.booktracker",
    exp: NOW + 86400,
    iat: NOW - 1,
    sub: SUB,
    nonce: createHash("sha256").update(RAW_NONCE).digest("hex"),
    email: "reader@example.com",
    email_verified: true,
    ...overrides,
  };
}

function token(
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {alg: "RS256", kid: KID},
  key: KeyObject = apple1.privateKey,
): string {
  const signed = `${segment(header)}.${segment(payload)}`;
  return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), key).toString("base64url")}`;
}

const verifyToken = (idToken: string, rawNonce = RAW_NONCE) =>
  apple.verifyAppleIdentityToken(idToken, rawNonce, keyFor, NOW_MS);

async function rejection(idToken: string, rawNonce = RAW_NONCE): Promise<string> {
  try {
    await verifyToken(idToken, rawNonce);
  } catch (error) {
    assert.ok(error instanceof apple.AppleTokenError, String(error));
    return error.reason;
  }
  return "accepted";
}

test("a token Apple signed for the app, bound to the page's nonce, names the Apple user", async () => {
  assert.deepEqual(await verifyToken(token(claims())), {
    sub: SUB,
    email: "reader@example.com",
    emailVerified: true,
  });
  // Apple sends the flag as a string too; anything else is not verified.
  assert.equal((await verifyToken(token(claims({email_verified: "true"})))).emailVerified, true);
  assert.equal((await verifyToken(token(claims({email_verified: "false"})))).emailVerified, false);
  assert.equal((await verifyToken(token(claims({email_verified: undefined})))).emailVerified, false);
  assert.equal((await verifyToken(token(claims({email: undefined})))).email, null);
  assert.equal((await verifyToken(token(claims({email: ""})))).email, null);
});

test("a token is refused for each thing that can be wrong with it", async () => {
  const valid = token(claims());
  const [header, payload, signature] = valid.split(".");
  // Positive control: the same token passes before each change below.
  assert.equal(await rejection(valid), "accepted");

  // Issued to someone else: the web Services ID, another app, or a list.
  assert.equal(await rejection(token(claims({aud: "com.ankile.booktracker.web"}))), "audience");
  assert.equal(await rejection(token(claims({aud: "com.example.other"}))), "audience");
  assert.equal(await rejection(token(claims({aud: ["com.ankile.booktracker"]}))), "audience");
  assert.equal(await rejection(token(claims({iss: "https://appleid.apple.com.example.org"}))), "issuer");

  assert.equal(await rejection(token(claims({exp: NOW}))), "expired");
  assert.equal(await rejection(token(claims({exp: String(NOW + 60)}))), "expired");
  // Ten minutes old is the limit; a minute ahead is clock skew.
  assert.equal(await rejection(token(claims({iat: NOW - 600}))), "accepted");
  assert.equal(await rejection(token(claims({iat: NOW - 601}))), "stale");
  assert.equal(await rejection(token(claims({iat: NOW + 60}))), "accepted");
  assert.equal(await rejection(token(claims({iat: NOW + 61}))), "stale");
  assert.equal(await rejection(token(claims({iat: undefined}))), "stale");

  // The nonce claim is the digest of the verifier only this page holds.
  assert.equal(await rejection(valid, "another-nonce"), "nonce");
  assert.equal(await rejection(token(claims({nonce: RAW_NONCE}))), "nonce");
  assert.equal(await rejection(token(claims({nonce: undefined}))), "nonce");
  assert.equal(await rejection(token(claims({sub: ""}))), "subject");
  assert.equal(await rejection(token(claims({sub: 7}))), "subject");

  // Signed by someone who is not Apple, or changed after signing.
  assert.equal(await rejection(token(claims(), {alg: "RS256", kid: KID}, stranger.privateKey)), "signature");
  assert.equal(await rejection(`${header}.${segment(claims({sub: "someone-else"}))}.${signature}`), "signature");
  assert.equal(await rejection(`${header}.${payload}.`), "signature");
  assert.equal(await rejection(token(claims(), {alg: "RS256", kid: "unknown"})), "unknown-key");

  // The algorithm is pinned: an unsigned token, and one "signed" with the
  // public key as an HMAC secret, never reach the signature check.
  assert.equal(await rejection(`${segment({alg: "none", kid: KID})}.${payload}.`), "algorithm");
  const hmacHeader = segment({alg: "HS256", kid: KID});
  const hmac = createHmac("sha256", apple1.publicKey.export({format: "pem", type: "spki"}))
    .update(`${hmacHeader}.${payload}`).digest("base64url");
  assert.equal(await rejection(`${hmacHeader}.${payload}.${hmac}`), "algorithm");

  assert.equal(await rejection("not-a-token"), "malformed");
  assert.equal(await rejection(`${header}.${payload}.${signature}.extra`), "malformed");
  assert.equal(await rejection(`!!!.${payload}.${signature}`), "malformed");
  assert.equal(await rejection(`${segment([1])}.${payload}.${signature}`), "malformed");
  assert.equal(await rejection(`${segment({alg: "RS256"})}.${payload}.${signature}`), "malformed");
});

test("a key that is not RSA is not used, even under a known key id", async () => {
  const ec = generateKeyPairSync("ec", {namedCurve: "P-256"});
  const ecJwk: JsonWebKey = {...ec.publicKey.export({format: "jwk"}), kid: KID};
  const signed = `${segment({alg: "RS256", kid: KID})}.${segment(claims())}`;
  const ecToken = `${signed}.${sign("SHA256", Buffer.from(signed), ec.privateKey).toString("base64url")}`;
  await assert.rejects(
    apple.verifyAppleIdentityToken(ecToken, RAW_NONCE, async () => ecJwk, NOW_MS),
    (error: unknown) => error instanceof apple.AppleTokenError && error.reason === "unknown-key",
  );
});

test("Apple's keys are fetched once an hour, and once a minute for a key id not yet seen", async () => {
  let clock = 0;
  let loads = 0;
  let published: JsonWebKey[] = [{kty: "RSA", kid: "a"}];
  const lookup = apple.cachedAppleKeys(async () => {
    loads += 1;
    return published;
  }, () => clock);

  assert.equal((await lookup("a"))?.kid, "a");
  assert.equal((await lookup("a"))?.kid, "a");
  assert.equal(loads, 1, "a cached key needs no request");

  // An unknown key id right after a load is answered from the cache.
  assert.equal(await lookup("b"), null);
  assert.equal(loads, 1);
  // A minute later it is worth one more look: Apple may have rotated.
  published = [{kty: "RSA", kid: "a"}, {kty: "RSA", kid: "b"}];
  clock = 60_001;
  assert.equal((await lookup("b"))?.kid, "b");
  assert.equal(loads, 2);

  clock += 60 * 60 * 1000;
  assert.equal((await lookup("a"))?.kid, "a");
  assert.equal(loads, 2, "still inside the hour");
  clock += 1;
  published = [{kty: "RSA", kid: "b"}];
  assert.equal(await lookup("a"), null, "a retired key is dropped at the hourly reload");
  assert.equal(loads, 3);
});

test("the key request reads Apple's published set and fails loudly on a bad answer", async (t) => {
  const fetched = t.mock.method(global, "fetch", async () =>
    new Response(JSON.stringify({keys: [appleJwk, "junk"]}), {status: 200}));
  assert.deepEqual(await apple.fetchAppleKeys(), [appleJwk]);
  assert.equal(String(fetched.mock.calls[0].arguments[0]), "https://appleid.apple.com/auth/keys");
  fetched.mock.mockImplementation(async () => new Response("down", {status: 503}));
  await assert.rejects(apple.fetchAppleKeys(), /status 503/);
  fetched.mock.mockImplementation(async () => new Response(JSON.stringify({}), {status: 200}));
  await assert.rejects(apple.fetchAppleKeys(), /no keys/);
});

interface FakeUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  providers: Array<{providerId: string; uid: string}>;
}

// The Auth operations the exchange uses, over an in-memory user list. The
// same flows run against the Auth emulator in
// tests/apple-native-emulator.test.ts.
function fakeAccounts(users: FakeUser[], failLink = false): AppleAccounts & {calls: string[]} {
  const calls: string[] = [];
  const view = (user: FakeUser | undefined): AppleAccount | null => user === undefined ? null : {
    uid: user.uid,
    appleIds: user.providers.filter((provider) => provider.providerId === "apple.com").map((provider) => provider.uid),
    providers: user.providers.length,
  };
  return {
    calls,
    byAppleId: async (sub) => view(users.find((user) =>
      user.providers.some((provider) => provider.providerId === "apple.com" && provider.uid === sub))),
    byEmail: async (email) => view(users.find((user) => user.email === email)),
    byUid: async (uid) => view(users.find((user) => user.uid === uid)),
    create: async (verifiedEmail) => {
      const uid = `created-${users.length}`;
      users.push({uid, email: verifiedEmail, emailVerified: true, providers: []});
      calls.push(`create ${verifiedEmail}`);
      return uid;
    },
    linkApple: async (uid, sub) => {
      calls.push(`link ${uid} ${sub}`);
      if (failLink) throw new Error("link failed");
      const user = users.find((candidate) => candidate.uid === uid);
      assert.ok(user);
      user.providers.push({providerId: "apple.com", uid: sub});
    },
    signInToken: async (uid) => `token-for-${uid}`,
  };
}

const IDENTITY: AppleIdentity = {sub: SUB, email: "reader@example.com", emailVerified: true};
const password = (uid: string, email: string): FakeUser =>
  ({uid, email, emailVerified: true, providers: [{providerId: "password", uid: email}]});

async function refusal(run: Promise<unknown>): Promise<{code: unknown; reason: unknown}> {
  try {
    await run;
  } catch (error) {
    const {code, details} = error as {code?: unknown; details?: {reason?: unknown}};
    return {code, reason: details?.reason};
  }
  return {code: "ok", reason: null};
}

test("Connect Apple attaches the Apple user to the signed-in account, once", async () => {
  const users = [password("owner", "owner@example.com"), password("other", "other@example.com")];
  const accounts = fakeAccounts(users);
  assert.deepEqual(await apple.linkAppleIdentity("owner", IDENTITY, accounts), {linked: true});
  assert.deepEqual(accounts.calls, [`link owner ${SUB}`]);
  assert.deepEqual(users[0].providers.map((provider) => provider.providerId), ["password", "apple.com"]);

  // A repeat (a retry, a second device) changes nothing.
  assert.deepEqual(await apple.linkAppleIdentity("owner", IDENTITY, accounts), {linked: true});
  assert.equal(accounts.calls.length, 1);

  // The same Apple user cannot also be attached to someone else.
  assert.deepEqual(
    await refusal(apple.linkAppleIdentity("other", IDENTITY, accounts)),
    {code: "already-exists", reason: "apple-in-use"},
  );
  // Nor a second Apple user to an account that already has one.
  assert.deepEqual(
    await refusal(apple.linkAppleIdentity("owner", {...IDENTITY, sub: "another-apple-user"}, accounts)),
    {code: "failed-precondition", reason: "other-apple-linked"},
  );
  // An ID token can outlive its account.
  assert.deepEqual(
    await refusal(apple.linkAppleIdentity("deleted", {...IDENTITY, sub: "third-apple-user"}, accounts)),
    {code: "failed-precondition", reason: "account-inactive"},
  );
  assert.equal(accounts.calls.length, 1, "no refusal wrote anything");
});

test("Continue with Apple signs in the account the Apple user is attached to", async () => {
  const users = [password("owner", "owner@example.com")];
  users[0].providers.push({providerId: "apple.com", uid: SUB});
  const accounts = fakeAccounts(users);
  // The Apple user decides, not the email: Hide My Email and a changed
  // address both leave the link where it is.
  assert.deepEqual(
    await apple.signInWithAppleIdentity({...IDENTITY, email: "relay@privaterelay.appleid.com"}, accounts),
    {customToken: "token-for-owner"},
  );
  assert.deepEqual(await apple.signInWithAppleIdentity({...IDENTITY, email: null}, accounts), {customToken: "token-for-owner"});
  assert.deepEqual(accounts.calls, []);
});

test("Continue with Apple creates the account for a new Apple user", async () => {
  const users = [password("owner", "owner@example.com")];
  const accounts = fakeAccounts(users);
  assert.deepEqual(await apple.signInWithAppleIdentity(IDENTITY, accounts), {customToken: "token-for-created-1"});
  assert.deepEqual(accounts.calls, [
    "create reader@example.com",
    `link created-1 ${SUB}`,
  ]);
  // The next sign-in finds it by the Apple user.
  assert.deepEqual(await apple.signInWithAppleIdentity(IDENTITY, accounts), {customToken: "token-for-created-1"});
  assert.equal(accounts.calls.length, 2);
});

test("Continue with Apple never takes over an account that has the same email", async () => {
  const users = [password("owner", "reader@example.com")];
  const accounts = fakeAccounts(users);
  assert.deepEqual(
    await refusal(apple.signInWithAppleIdentity(IDENTITY, accounts)),
    {code: "already-exists", reason: "email-in-use"},
  );
  assert.deepEqual(accounts.calls, []);
  assert.deepEqual(users[0].providers.map((provider) => provider.providerId), ["password"]);
});

test("Continue with Apple uses an email only when Apple vouches for it", async () => {
  const accounts = fakeAccounts([]);
  assert.deepEqual(
    await refusal(apple.signInWithAppleIdentity({...IDENTITY, email: null}, accounts)),
    {code: "failed-precondition", reason: "no-email"},
  );
  assert.deepEqual(
    await refusal(apple.signInWithAppleIdentity({...IDENTITY, emailVerified: false}, accounts)),
    {code: "failed-precondition", reason: "no-email"},
  );
  assert.deepEqual(accounts.calls, []);

  // An unverified address finds no account either: one waiting for its
  // link is not handed to whoever names its address.
  const users: FakeUser[] = [{uid: "waiting", email: "reader@example.com", emailVerified: true, providers: []}];
  const waiting = fakeAccounts(users);
  assert.deepEqual(
    await refusal(apple.signInWithAppleIdentity({...IDENTITY, emailVerified: false}, waiting)),
    {code: "failed-precondition", reason: "no-email"},
  );
  assert.deepEqual(waiting.calls, []);
  assert.deepEqual(users[0].providers, []);
});

test("an account whose link never landed is finished on the next attempt", async () => {
  const users: FakeUser[] = [];
  await assert.rejects(apple.signInWithAppleIdentity(IDENTITY, fakeAccounts(users, true)), /link failed/);
  assert.deepEqual(users.map((user) => user.providers.length), [0], "created, not linked");

  const accounts = fakeAccounts(users);
  assert.deepEqual(await apple.signInWithAppleIdentity(IDENTITY, accounts), {customToken: "token-for-created-0"});
  assert.deepEqual(accounts.calls, [`link created-0 ${SUB}`], "no second account");
  assert.equal(users.length, 1);
});

test("the request is an ID token, the page's nonce and optionally the account to connect", () => {
  const idToken = token(claims());
  assert.deepEqual(endpoint.decodeAppleNativeRequest({idToken, rawNonce: RAW_NONCE}), {idToken, rawNonce: RAW_NONCE, linkTo: null});
  assert.deepEqual(
    endpoint.decodeAppleNativeRequest({idToken, rawNonce: RAW_NONCE, linkTo: "owner"}),
    {idToken, rawNonce: RAW_NONCE, linkTo: "owner"},
  );
  for (const bad of [
    null,
    "token",
    [idToken],
    {idToken},
    {rawNonce: RAW_NONCE},
    {idToken: "", rawNonce: RAW_NONCE},
    {idToken, rawNonce: ""},
    {idToken: "a".repeat(4097), rawNonce: RAW_NONCE},
    {idToken, rawNonce: "n".repeat(129)},
    {idToken, rawNonce: RAW_NONCE, linkTo: ""},
    {idToken, rawNonce: RAW_NONCE, linkTo: null},
    {idToken, rawNonce: RAW_NONCE, linkTo: 7},
    {idToken, rawNonce: RAW_NONCE, uid: "owner"},
  ]) {
    assert.equal(endpoint.decodeAppleNativeRequest(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("the endpoint connects Apple only to the account the caller is signed in to", async () => {
  const users = [password("owner", "owner@example.com"), password("other", "other@example.com")];
  const accounts = fakeAccounts(users);
  const exchange = {keyFor, accounts, nowMs: NOW_MS};
  const idToken = token(claims());
  const link = (linkTo: string, callerUid: string | null) =>
    endpoint.exchangeAppleToken({idToken, rawNonce: RAW_NONCE, linkTo}, callerUid, exchange);

  // Naming an account is not being signed in to it.
  assert.deepEqual(await refusal(link("owner", null)), {code: "unauthenticated", reason: undefined});
  assert.deepEqual(await refusal(link("owner", "other")), {code: "unauthenticated", reason: undefined});
  assert.deepEqual(await refusal(link("other", "owner")), {code: "unauthenticated", reason: undefined});
  assert.deepEqual(accounts.calls, []);

  assert.deepEqual(await link("owner", "owner"), {linked: true});
  assert.deepEqual(accounts.calls, [`link owner ${SUB}`]);

  // Without an account to connect it is a sign-in, signed in or not.
  assert.deepEqual(
    await endpoint.exchangeAppleToken({idToken, rawNonce: RAW_NONCE}, null, exchange),
    {customToken: "token-for-owner"},
  );
  assert.deepEqual(
    await endpoint.exchangeAppleToken({idToken, rawNonce: RAW_NONCE}, "other", exchange),
    {customToken: "token-for-owner"},
  );
  assert.deepEqual(accounts.calls.length, 1, "a sign-in links nothing");
  assert.deepEqual(
    await refusal(endpoint.exchangeAppleToken({idToken}, "owner", exchange)),
    {code: "invalid-argument", reason: undefined},
  );
});

test("the endpoint gives a refused token one answer, whatever was wrong with it", async () => {
  const accounts = fakeAccounts([password("owner", "owner@example.com")]);
  const exchange = {keyFor, accounts, nowMs: NOW_MS};
  for (const idToken of [
    token(claims({aud: "com.ankile.booktracker.web"})),
    token(claims(), {alg: "RS256", kid: KID}, stranger.privateKey),
    token(claims({iat: NOW - 601})),
    "not-a-token",
  ]) {
    for (const [request, callerUid] of [
      [{idToken, rawNonce: RAW_NONCE}, null],
      [{idToken, rawNonce: RAW_NONCE, linkTo: "owner"}, "owner"],
    ] as const) {
      assert.deepEqual(
        await refusal(endpoint.exchangeAppleToken(request, callerUid, exchange)),
        {code: "invalid-argument", reason: "apple-token"},
      );
    }
  }
  // The right token with the wrong verifier is refused the same way.
  assert.deepEqual(
    await refusal(endpoint.exchangeAppleToken({idToken: token(claims()), rawNonce: "another-nonce"}, null, exchange)),
    {code: "invalid-argument", reason: "apple-token"},
  );
  assert.deepEqual(accounts.calls, []);

  // A failure that is not a refused token is not disguised as one.
  const down = {...exchange, keyFor: async () => { throw new Error("Apple key request failed with status 503."); }};
  await assert.rejects(
    endpoint.exchangeAppleToken({idToken: token(claims()), rawNonce: RAW_NONCE}, null, down),
    /status 503/,
  );
});
