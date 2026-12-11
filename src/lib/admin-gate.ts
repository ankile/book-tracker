import { ADMIN_UID } from './admin-uid.ts';

interface GateUser {
  uid: string;
  emailVerified: boolean;
  reload(): Promise<void>;
  getIdToken(forceRefresh: boolean): Promise<string>;
}

// Cosmetic gate at the shared boundary: every admin/* route renders inside
// the admin layout, which shows nothing of the console until this resolves
// true, and non-admins (or signed-out visitors) get the same 404 text an
// unknown route renders. That hides the route from a casual visitor but not
// from anyone who looks: this file ships in the client bundle, UID and all,
// and a static host answers /admin with the same 200 shell as every other
// path. The gates that actually matter are server-side: the admin callables
// and the isOperator rule re-check UID + email_verified before any data.
//
// It runs in the layout component rather than in a load function: SvelteKit
// renders nothing, root layout included, until every load resolves, so a
// load waiting on Auth's restore left a cold launch to an admin URL blank
// instead of showing the app shell.
export async function isConfirmedOperator(auth: {
  authStateReady(): Promise<void>;
  readonly currentUser: GateUser | null;
}): Promise<boolean> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || user.uid !== ADMIN_UID) return false;
  // Two independent round trips, run together. The verified flag was set by
  // the Admin SDK, so a long-lived local session may still hold the stale
  // value; reload fetches the current one (authStateReady reloads only on a
  // fresh page load, not when the console is entered later). The ID token is
  // refreshed too: the server gates check the email_verified claim inside
  // the token, which can lag the account flag by up to an hour.
  await Promise.all([user.reload(), user.getIdToken(true)]);
  return user.emailVerified;
}
