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
    return idToken ? { idToken, rawNonce } : null;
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
  return { idToken: result.authorization.id_token, rawNonce };
}
