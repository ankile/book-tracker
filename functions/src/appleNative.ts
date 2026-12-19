import * as functions from "firebase-functions/v1";
import {Buffer} from "node:buffer";
import {createHash, createPublicKey, verify} from "node:crypto";
import type {JsonWebKey} from "node:crypto";
import {getAuth} from "firebase-admin/auth";
import type {Auth, UserRecord} from "firebase-admin/auth";

// Sign in with Apple from the iPhone shell.
//
// The shell asks AuthenticationServices for a credential, and Apple issues
// that identity token to the app: its audience is the bundle ID. Firebase's
// Apple provider checks a token handed to the web SDK against the web
// Services ID alone ("The audience in ID Token [com.ankile.booktracker]
// does not match the expected audience com.ankile.booktracker.web";
// appleSignInConfig.bundleIds does not change that), so the page inside the
// shell cannot use signInWithCredential or linkWithCredential with it.
//
// This module does the check Firebase refuses to do, then attaches the same
// `apple.com` identity Firebase would have: Apple's `sub` is one value per
// developer team, so the app's token and the web popup's token name the
// same Apple user, and an account linked here signs in on the web with the
// ordinary popup (and the other way round).

export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_APP_AUDIENCE = "com.ankile.booktracker";
export const APPLE_PROVIDER = "apple.com";
// The page calls straight after Apple answers. Ten minutes bounds how long
// a token and its nonce are worth anything to whoever else sees them.
export const MAX_TOKEN_AGE_SECONDS = 10 * 60;
const CLOCK_SKEW_SECONDS = 60;

export type AppleTokenRejection =
  | "malformed"
  | "algorithm"
  | "unknown-key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "stale"
  | "nonce"
  | "subject";

export class AppleTokenError extends Error {
  readonly reason: AppleTokenRejection;
  constructor(reason: AppleTokenRejection) {
    super(`Apple identity token rejected: ${reason}`);
    this.reason = reason;
  }
}

export interface AppleIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

export type AppleKeyLookup = (_kid: string) => Promise<JsonWebKey | null>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A token segment is caller input: text that is not base64url JSON is a
// rejected token, not a crash.
function decodeSegment(segment: string): Record<string, unknown> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new AppleTokenError("malformed");
  }
  if (!isRecord(decoded)) throw new AppleTokenError("malformed");
  return decoded;
}

// The page keeps the raw nonce and gives Apple only its SHA-256 digest, so
// a token is useless to anyone who does not also hold the page's verifier.
export function nonceDigest(rawNonce: string): string {
  return createHash("sha256").update(rawNonce).digest("hex");
}

export async function verifyAppleIdentityToken(
  idToken: string,
  rawNonce: string,
  keyFor: AppleKeyLookup,
  nowMs: number,
): Promise<AppleIdentity> {
  const segments = idToken.split(".");
  if (segments.length !== 3) throw new AppleTokenError("malformed");
  const [headerSegment, claimsSegment, signatureSegment] = segments;
  const header = decodeSegment(headerSegment);
  if (typeof header.kid !== "string") throw new AppleTokenError("malformed");
  // Pinned, never read from the token: "none" and the HMAC family would
  // let the caller choose how the token is checked.
  if (header.alg !== "RS256") throw new AppleTokenError("algorithm");
  const jwk = await keyFor(header.kid);
  if (jwk === null || jwk.kty !== "RSA") throw new AppleTokenError("unknown-key");
  const signed = verify(
    "RSA-SHA256",
    Buffer.from(`${headerSegment}.${claimsSegment}`),
    createPublicKey({key: jwk, format: "jwk"}),
    Buffer.from(signatureSegment, "base64url"),
  );
  if (!signed) throw new AppleTokenError("signature");

  const claims = decodeSegment(claimsSegment);
  const now = nowMs / 1000;
  if (claims.iss !== APPLE_ISSUER) throw new AppleTokenError("issuer");
  if (claims.aud !== APPLE_APP_AUDIENCE) throw new AppleTokenError("audience");
  if (typeof claims.exp !== "number" || claims.exp <= now) throw new AppleTokenError("expired");
  if (
    typeof claims.iat !== "number" ||
    claims.iat > now + CLOCK_SKEW_SECONDS ||
    now - claims.iat > MAX_TOKEN_AGE_SECONDS
  ) {
    throw new AppleTokenError("stale");
  }
  if (claims.nonce !== nonceDigest(rawNonce)) throw new AppleTokenError("nonce");
  if (typeof claims.sub !== "string" || claims.sub === "") throw new AppleTokenError("subject");
  return {
    sub: claims.sub,
    email: typeof claims.email === "string" && claims.email !== "" ? claims.email : null,
    // Apple sends the flag as a boolean or as the string "true".
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
  };
}

export const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";
const KEYS_TTL_MS = 60 * 60 * 1000;
// Apple rotates keys rarely; a key id the cache lacks is usually a forged
// token. One reload a minute is enough to pick up a real rotation.
const KEYS_RELOAD_FLOOR_MS = 60 * 1000;
const KEYS_TIMEOUT_MS = 5000;

export async function fetchAppleKeys(): Promise<JsonWebKey[]> {
  const response = await fetch(APPLE_KEYS_URL, {signal: AbortSignal.timeout(KEYS_TIMEOUT_MS)});
  if (!response.ok) throw new Error(`Apple key request failed with status ${response.status}.`);
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.keys)) throw new Error("Apple key response has no keys.");
  return body.keys.filter(isRecord);
}

// One per instance, so a warm instance verifies without a request to Apple.
export function cachedAppleKeys(
  load: () => Promise<JsonWebKey[]> = fetchAppleKeys,
  now: () => number = Date.now,
): AppleKeyLookup {
  let keys = new Map<string, JsonWebKey>();
  let loadedAt: number | null = null;
  return async (kid) => {
    const age = loadedAt === null ? Infinity : now() - loadedAt;
    if (age > KEYS_TTL_MS || (!keys.has(kid) && age > KEYS_RELOAD_FLOOR_MS)) {
      const loaded = await load();
      keys = new Map(loaded.flatMap((key): Array<[string, JsonWebKey]> =>
        typeof key.kid === "string" ? [[key.kid, key]] : []));
      loadedAt = now();
    }
    return keys.get(kid) ?? null;
  };
}

export interface AppleAccount {
  uid: string;
  // The Apple user ids linked to the account (Firebase allows one).
  appleIds: string[];
  // How many sign-in methods the account has, password included.
  providers: number;
}

export interface AppleAccounts {
  byAppleId(_sub: string): Promise<AppleAccount | null>;
  byEmail(_email: string): Promise<AppleAccount | null>;
  byUid(_uid: string): Promise<AppleAccount | null>;
  // A new account with this address, marked verified.
  create(_verifiedEmail: string): Promise<string>;
  linkApple(_uid: string, _sub: string): Promise<void>;
  signInToken(_uid: string): Promise<string>;
}

// `reason` is what the page branches on; the message is only a fallback.
export type AppleExchangeRefusal =
  | "apple-in-use"
  | "other-apple-linked"
  | "email-in-use"
  | "no-email"
  | "account-inactive";

function refuse(
  code: functions.https.FunctionsErrorCode,
  message: string,
  reason: AppleExchangeRefusal,
): never {
  throw new functions.https.HttpsError(code, message, {reason});
}

// Connect Apple: attach the Apple user to the signed-in account.
export async function linkAppleIdentity(
  uid: string,
  identity: AppleIdentity,
  accounts: AppleAccounts,
): Promise<{linked: true}> {
  const owner = await accounts.byAppleId(identity.sub);
  if (owner !== null) {
    if (owner.uid === uid) return {linked: true};
    refuse("already-exists", "This Apple Account is already connected to another reader.", "apple-in-use");
  }
  const caller = await accounts.byUid(uid);
  // An ID token outlives a deleted account by up to an hour.
  if (caller === null) refuse("failed-precondition", "This account is not active.", "account-inactive");
  if (caller.appleIds.length > 0) {
    refuse("failed-precondition", "A different Apple Account is already connected.", "other-apple-linked");
  }
  await accounts.linkApple(uid, identity.sub);
  return {linked: true};
}

// Continue with Apple: a sign-in token for the account the Apple user
// belongs to, creating the account when there is none, as the web popup
// does through Firebase.
export async function signInWithAppleIdentity(
  identity: AppleIdentity,
  accounts: AppleAccounts,
): Promise<{customToken: string}> {
  const owner = await accounts.byAppleId(identity.sub);
  if (owner !== null) return {customToken: await accounts.signInToken(owner.uid)};
  // Every data endpoint requires a verified email address, so an account
  // without one could do nothing. Only an address Apple vouches for is
  // used below, to create an account or to find one.
  if (identity.email === null || !identity.emailVerified) {
    refuse("failed-precondition", "Apple did not share a verified email address.", "no-email");
  }
  const sameEmail = await accounts.byEmail(identity.email);
  let uid: string;
  if (sameEmail === null) {
    uid = await accounts.create(identity.email);
  } else if (sameEmail.providers === 0) {
    // Creating and linking are two calls. An account with this address and
    // no way to sign in is one whose link never landed; finish it rather
    // than strand the address behind "email in use".
    uid = sameEmail.uid;
  } else {
    // Never merged silently: the reader proves the existing account with
    // its password and connects Apple from Settings.
    refuse("already-exists", "An account already uses this email address.", "email-in-use");
  }
  await accounts.linkApple(uid, identity.sub);
  return {customToken: await accounts.signInToken(uid)};
}

function isAuthError(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

export function adminAppleAccounts(auth: Auth = getAuth()): AppleAccounts {
  const account = (user: UserRecord): AppleAccount => ({
    uid: user.uid,
    appleIds: user.providerData
      .filter((provider) => provider.providerId === APPLE_PROVIDER)
      .map((provider) => provider.uid),
    providers: user.providerData.length,
  });
  // The Admin SDK reports "no such user" by throwing; here it is an answer.
  const orNull = async (lookup: Promise<UserRecord>): Promise<AppleAccount | null> => {
    try {
      return account(await lookup);
    } catch (error) {
      if (isAuthError(error, "auth/user-not-found")) return null;
      throw error;
    }
  };
  return {
    byAppleId: (sub) => orNull(auth.getUserByProviderUid(APPLE_PROVIDER, sub)),
    byEmail: (email) => orNull(auth.getUserByEmail(email)),
    byUid: (uid) => orNull(auth.getUser(uid)),
    create: async (verifiedEmail) => (await auth.createUser({email: verifiedEmail, emailVerified: true})).uid,
    // Apple's user id is the whole link. Its email is left out: the
    // account keeps its own address, and an Apple address that happens to
    // belong to another account is no reason to refuse the link.
    linkApple: async (uid, sub) => {
      await auth.updateUser(uid, {providerToLink: {providerId: APPLE_PROVIDER, uid: sub}});
    },
    signInToken: (uid) => auth.createCustomToken(uid),
  };
}
