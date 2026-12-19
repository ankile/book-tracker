// Keep the verifier in this tab. The signed token carries only its SHA-256 digest.
type AppleResponse = { authorization: { state: string; id_token: string } };
type AppleSDK = {
  init(options: {clientId: string; scope: string; redirectURI: string; state: string; nonce: string; usePopup: true}): void;
  signIn(): Promise<AppleResponse>;
};
type AppleWindow = Window & {AppleID?: {auth: AppleSDK}};

const clientId = 'com.ankile.booktracker.web';
const origin = 'https://book.ankile.com';
let loading: Promise<AppleSDK> | undefined;

function loadSDK(): Promise<AppleSDK> {
  const apple = (window as AppleWindow).AppleID;
  if (apple) return Promise.resolve(apple.auth);
  if (!loading) {
    loading = new Promise<AppleSDK>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js';
      script.onload = () => {
        const sdk = (window as AppleWindow).AppleID;
        if (sdk) resolve(sdk.auth);
        else reject(new Error('Apple sign-in unavailable'));
      };
      script.onerror = () => reject(new Error('Apple sign-in unavailable'));
      document.head.append(script);
    }).finally(() => { loading = undefined; });
  }
  return loading;
}

function handlers() {
  return (window as Window & {
    webkit?: {messageHandlers?: {
      bookTracker?: unknown;
      bookTrackerApple?: {postMessage(nonce: string): Promise<string>};
    }};
  }).webkit?.messageHandlers;
}

export function appleAvailable() {
  return location.origin === origin && (!handlers()?.bookTracker || !!handlers()?.bookTrackerApple);
}

// Start loading before the click so Safari can open the popup during user activation.
export function prepareApple() {
  if (appleAvailable() && !handlers()?.bookTrackerApple) void loadSDK().catch(() => {
    // A click retries the download and surfaces a failure to the user.
  });
}

export async function authorizeApple() {
  if (!appleAvailable()) throw new Error('Apple sign-in unavailable');
  const rawNonce = crypto.randomUUID();
  const state = crypto.randomUUID();
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawNonce));
  const nonce = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const native = handlers()?.bookTrackerApple;
  if (native) {
    const idToken = await native.postMessage(nonce);
    return idToken ? { idToken, rawNonce, native: true } : null;
  }
  const sdk = await loadSDK();
  sdk.init({clientId, scope:'email', redirectURI: origin + '/', state, nonce, usePopup:true});
  const result = await sdk.signIn().catch((e: {error?:string}) => {
    if (e?.error === 'popup_closed_by_user' || e?.error === 'user_cancelled_authorize') return null;
    throw e;
  });
  if (!result) return null;
  if (result.authorization.state !== state || !result.authorization.id_token) {
    throw new Error('Apple sign-in changed. Please try again.');
  }
  return { idToken: result.authorization.id_token, rawNonce, native: false };
}

// Where the token came from decides who can check it. Apple issues the
// popup's token to the web Services ID, which Firebase's Apple provider
// accepts. It issues the shell's token to the app's bundle ID, which
// Firebase refuses ("audience ... does not match"), so that one goes to the
// auth-applenative function (functions/src/appleNative.ts) instead.
export interface AppleToken {
  idToken: string;
  rawNonce: string;
  native: boolean;
}

export interface AppleRoute {
  link(token: AppleToken, uid: string): Promise<void>;
  signIn(token: AppleToken): Promise<void>;
}

export interface AppleSession {
  currentUid(): string | null;
  web: AppleRoute;
  native: AppleRoute;
}

// The exchange function's request and answer: linkTo names the signed-in
// account to connect Apple to, and its absence asks for a sign-in token.
export interface AppleNativeRequest {
  idToken: string;
  rawNonce: string;
  linkTo?: string;
}
export type AppleNativeResponse = { linked: true } | { customToken: string };

export interface AppleExchangeClient {
  exchange(request: AppleNativeRequest): Promise<AppleNativeResponse>;
  // Re-read the signed-in account: the link was made server-side.
  refresh(): Promise<void>;
  startSession(customToken: string): Promise<void>;
}

export function nativeAppleRoute(client: AppleExchangeClient): AppleRoute {
  return {
    link: async (token, uid) => {
      // Without linkTo the function would sign in, and create a second
      // library for an Apple user it has not seen.
      const response = await client.exchange({ idToken: token.idToken, rawNonce: token.rawNonce, linkTo: uid });
      if (!('linked' in response)) throw new Error('Apple was not connected.');
      await client.refresh();
    },
    signIn: async (token) => {
      const response = await client.exchange({ idToken: token.idToken, rawNonce: token.rawNonce });
      if (!('customToken' in response) || typeof response.customToken !== 'string') {
        throw new Error('Apple sign-in returned no session.');
      }
      await client.startSession(response.customToken);
    },
  };
}

export async function completeApple(token: AppleToken, linkTo: string | undefined, session: AppleSession): Promise<void> {
  const route = token.native ? session.native : session.web;
  if (linkTo === undefined) {
    if (session.currentUid() !== null) throw new Error('Already signed in');
    await route.signIn(token);
    return;
  }
  if (session.currentUid() !== linkTo) throw new Error('Account changed');
  await route.link(token, linkTo);
}

// The reader sees one sentence; the cause goes to the console. Firebase
// errors carry `code`, the exchange function a `details.reason`, Apple's
// script an `error` string.
export function describeAppleFailure(cause: unknown): string {
  const failure = (typeof cause === 'object' && cause !== null ? cause : {}) as {
    code?: unknown;
    error?: unknown;
    details?: { reason?: unknown } | null;
  };
  const code = typeof failure.code === 'string' ? failure.code : null;
  const reason = typeof failure.details?.reason === 'string' ? failure.details.reason : null;
  const appleError = typeof failure.error === 'string' ? failure.error : null;
  if (code === 'auth/credential-already-in-use' || reason === 'apple-in-use') {
    return 'This Apple Account is already connected to another reader.';
  }
  if (
    code === 'auth/account-exists-with-different-credential' ||
    code === 'auth/email-already-in-use' ||
    reason === 'email-in-use'
  ) {
    return 'Log in with your password, then connect Apple in My site → Settings.';
  }
  if (code === 'auth/provider-already-linked' || reason === 'other-apple-linked') {
    return 'A different Apple Account is already connected.';
  }
  if (reason === 'no-email') return 'Apple did not share an email address, so no library could be created.';
  if (reason === 'account-inactive') return 'This account is no longer active.';
  if (code === 'auth/user-disabled') return 'This account has been disabled. Contact the administrator for help.';
  if (appleError === 'popup_blocked_by_browser') return 'Allow pop-ups for this site and try again.';
  if (code === 'auth/network-request-failed' || code === 'functions/unavailable' || code === 'functions/deadline-exceeded') {
    return 'Could not reach the sign-in service. Please try again.';
  }
  // Named, so a failure nobody planned for can be told apart from a report.
  const label = reason ?? code ?? appleError;
  return label === null ? 'Could not use Apple. Please try again.' : `Could not use Apple (${label}). Please try again.`;
}
