// Runtime identities (SEC-022). Each function runs as a dedicated service
// account instead of the project-Editor defaults, so a code-execution bug
// is bounded by the roles below rather than escalating to the project.
// The accounts and their bindings live in IAM (see MIGRATIONS.md,
// 2026-08-27); this file only names them.
//
// publicweb-runtime: roles/datastore.viewer, conditioned by IAM to the
// (default) database only (SEC-097: `resource.name` condition). The one
// function strangers reach can read the default database — Firestore IAM
// has no collection scoping — and nothing else: no writes, no Auth, no
// deploys, and no access to the `secrets` database where the integration
// credentials live (SEC-004), so a renderer compromise cannot reach a
// credential.
export const PUBLICWEB_RUNTIME_SERVICE_ACCOUNT =
  "publicweb-runtime@book-tracker-d8f24.iam.gserviceaccount.com";

// functions-runtime: roles/datastore.user, roles/firebaseauth.viewer
// (admin overview lists users), roles/eventarc.eventReceiver plus
// run.invoker on every Eventarc-fed gen2 service (toggl-syncqueue,
// deletebookupdates, the three catalog projection triggers), and
// secretAccessor on FUNCTIONS_CONFIG_EXPORT (booksapi). Callables and
// triggers all need Firestore writes, so they share one identity.
//
// The run.invoker binding is per service and `firebase deploy` does not
// create it: a NEW gen2 trigger is created without one, Eventarc's
// deliveries are refused ("IAM principal lacks run.routes.invoke") and,
// with retry: true, retried for up to 24 hours. After deploying a new
// trigger, grant it:
//   gcloud run services add-iam-policy-binding <service> --region=europe-west1 \
//     --member=serviceAccount:functions-runtime@book-tracker-d8f24.iam.gserviceaccount.com \
//     --role=roles/run.invoker
// (2026-09-01: the three projection triggers were deployed without it and
// refused every delivery for ~25 minutes until the grant landed.)
export const FUNCTIONS_RUNTIME_SERVICE_ACCOUNT =
  "functions-runtime@book-tracker-d8f24.iam.gserviceaccount.com";

// apple-auth-runtime: the one identity that can write to Firebase Auth. It
// runs auth-applenative alone (appleNative.ts), which links an Apple user
// to an account, creates the account for a new Apple user and signs
// sign-in tokens. Its bindings are exactly that: the project custom role
// appleAuthExchange (firebaseauth.users.get, .create, .update) and
// roles/iam.serviceAccountTokenCreator on itself, which is how the Admin
// SDK signs a custom token without a key file. No Firestore, no secrets, no
// deletes. Whoever runs code as this account can sign in as any reader, so
// nothing else may run as it. Created 2026-12-19:
//   gcloud iam service-accounts create apple-auth-runtime
//   gcloud iam roles create appleAuthExchange --project=book-tracker-d8f24 \
//     --permissions=firebaseauth.users.get,firebaseauth.users.create,firebaseauth.users.update
//   gcloud projects add-iam-policy-binding book-tracker-d8f24 \
//     --member=serviceAccount:apple-auth-runtime@book-tracker-d8f24.iam.gserviceaccount.com \
//     --role=projects/book-tracker-d8f24/roles/appleAuthExchange
//   gcloud iam service-accounts add-iam-policy-binding \
//     apple-auth-runtime@book-tracker-d8f24.iam.gserviceaccount.com \
//     --member=serviceAccount:apple-auth-runtime@book-tracker-d8f24.iam.gserviceaccount.com \
//     --role=roles/iam.serviceAccountTokenCreator
export const APPLE_AUTH_RUNTIME_SERVICE_ACCOUNT =
  "apple-auth-runtime@book-tracker-d8f24.iam.gserviceaccount.com";

// Firestore and Auth events are delivered from Google's network, so the
// two Eventarc-driven gen2 services need no public ingress at all.
export const EVENT_INGRESS = "ALLOW_INTERNAL_ONLY" as const;

// Every callable is invokable by anyone (the Firebase SDK checks the ID
// token inside the handler, after the instance has been billed), and the
// Auth triggers fire once per sign-up. Without a cap the only ceiling is
// the region's CPU quota (~500 concurrent gen-1 instances shared by all of
// them), which an anonymous flood can fill at ~$900/day. Real traffic is a
// handful of calls per minute; these caps bound the spend rate and, with
// gen-1 concurrency of 1, also the fan-out any one function can inflict on
// the others. The trade is availability: once the cap is busy, further
// calls queue (gen-1 queues rather than rejecting, and still bills them),
// so an anonymous flood can hold admin-overview's two instances and delay
// the owner's own call. Raise deliberately.
export const CALLABLE_MAX_INSTANCES = 10;
export const ADMIN_MAX_INSTANCES = 2;
export const AUTH_TRIGGER_MAX_INSTANCES = 10;
// A reader signs in with Apple a few times a year. Two instances cover a
// cold start overlapping a retry and keep a flood of forged tokens from
// occupying more than that.
export const APPLE_AUTH_MAX_INSTANCES = 2;
