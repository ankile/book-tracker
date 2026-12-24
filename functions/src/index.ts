import {env} from "node:process";
import {initializeApp} from "firebase-admin/app";
import type {QueryDocumentSnapshot} from "firebase-admin/firestore";

initializeApp();

// During deploy discovery and tests FUNCTION_TARGET is unset, so every export
// group loads. In Cloud Functions runtime only the invoked target's module is
// required, cutting cold-start parse and initialization work. If an unfamiliar
// FUNCTION_TARGET format ever appears, fall back to exporting everything.
const EXPORT_GROUPS = [
  "deletebookupdates",
  "createUserDocument",
  "deleteUserDocument",
  "syncbooksharingprojection",
  "syncsharingsettingprojection",
  "syncsharingaccountprojection",
  "admin",
  "auth",
  "booksapi",
  "catalog",
  "telemetry",
  "timetracking",
  "liveactivity",
  "publicweb",
] as const;
const target = env.FUNCTION_TARGET || undefined;
function matchesTarget(name: string): boolean {
  if (!target) return true;
  return target === name || target.startsWith(`${name}-`) || target.startsWith(`${name}.`);
}
const targetKnown = !target || EXPORT_GROUPS.some(matchesTarget);
function shouldExport(name: string): boolean {
  return !targetKnown || matchesTarget(name);
}
function isExactSubtarget(group: string, sub: string): boolean {
  return target === `${group}-${sub}` || target === `${group}.${sub}`;
}

function loadV1(): typeof import("firebase-functions/v1") {
  return require("firebase-functions/v1") as typeof import("firebase-functions/v1");
}
function loadV2Firestore(): typeof import("firebase-functions/v2/firestore") {
  return require("firebase-functions/v2/firestore") as typeof import("firebase-functions/v2/firestore");
}
function loadFirestore(): typeof import("firebase-admin/firestore") {
  return require("firebase-admin/firestore") as typeof import("firebase-admin/firestore");
}
function loadRuntime(): typeof import("./runtime") {
  return require("./runtime") as typeof import("./runtime");
}

// No trigger touches book content: the client maintains finished in the
// same writeBatch as every page mutation (src/lib/utils/finished.ts).
// The bookIsFinished backstop trigger was deleted 2026-08-11; note that eur3
// rejects newly created gen1 Firestore triggers, so any future book trigger
// must be gen2 (lowercase name).

// Cascade-delete a book's updates subcollection. Runs server-side because
// the client may delete a book while offline, where it cannot reliably
// enumerate the subcollection (a cache-only getDocs would silently orphan
// whatever was not cached). v2 trigger: the eur3 multi-region database
// rejects newly created gen1 Firestore triggers, and gen2 requires
// lowercase function names.
// Generous timeout: recursiveDelete of a long-lived book's updates
// subcollection can outrun the 60s default. retry: recursiveDelete is
// idempotent, and without it one failed delivery (a transient Firestore
// error, an ingress misclassification) would orphan the subcollection
// silently and permanently.
if (shouldExport("deletebookupdates")) {
  const {onDocumentDeleted} = loadV2Firestore();
  const {getFirestore} = loadFirestore();
  const {EVENT_INGRESS, FUNCTIONS_RUNTIME_SERVICE_ACCOUNT} = loadRuntime();
  exports.deletebookupdates = onDocumentDeleted(
    {
      document: "users/{userId}/books/{bookId}",
      region: "europe-west1",
      timeoutSeconds: 300,
      retry: true,
      // Any signed-in account can create and delete its own books at will, so
      // this trigger is a free invocation amplifier; a small instance cap
      // keeps the spend rate bounded (deliveries queue) while real deletions
      // are rare.
      maxInstances: 5,
      serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
      ingressSettings: EVENT_INGRESS,
    },
    async (event) => {
      if (!event.data) return;
      await getFirestore().recursiveDelete(event.data.ref);
    });
}

// Create a user document when a new user signs up
if (shouldExport("createUserDocument")) {
  const functions = loadV1();
  const {getFirestore} = loadFirestore();
  const {AUTH_TRIGGER_MAX_INSTANCES, FUNCTIONS_RUNTIME_SERVICE_ACCOUNT} = loadRuntime();
  exports.createUserDocument = functions
    .region("europe-west1")
    // failurePolicy: the user document is created only here (users/{uid} has
    // no client write rule and timetracking-connect refuses to create it), so a
    // dropped sign-up event would leave an account that can never connect a
    // time tracker. The handler is idempotent (merge-set + conditional
    // lifecycle create).
    .runWith({
      serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
      maxInstances: AUTH_TRIGGER_MAX_INSTANCES,
      failurePolicy: true,
    })
    .auth.user()
    .onCreate(async (user) => {
      const db = getFirestore();
      const userRef = db.collection("users").doc(user.uid);
      const lifecycleRef = userRef.collection("timerLifecycle").doc("current");
      await db.runTransaction(async (tx) => {
        const lifecycle = await tx.get(lifecycleRef);
        tx.set(userRef, {
          email: user.email,
          uid: user.uid,
        }, {merge: true});
        if (!lifecycle.exists) {
          tx.set(lifecycleRef, {
            version: 1,
            state: "idle",
            cleared: null,
          });
        }
      });
      return null;
    });
}

// Account deletion is a soft delete (SEC-006, owner decision 2026-08-29):
// nothing is removed. The user document and every profile of the uid get
// a server-pinned `deletedAt`, and everything that acts on the account
// treats that tombstone as absence — the public renderer and the sitemap
// (publicWeb.ts), the time-tracking callables and queue worker, the
// admin overview, and the rules, which refuse the identity's profile
// writes for the hour its ID token outlives the account (verifiedAccount).
// Reading data, authors, queue rows, quotas and the ownership record stay
// exactly as they were; a username stays reserved by its tombstoned
// profile. Deletion prunes exactly two things, both deliberate, narrow
// exceptions to the soft-delete default and neither retained content:
// the profileDiscovery markers (search-index opt-in pointers — a deleted
// account leaves the search index; removed only while they still name
// this uid) and the Toggl credential in the secrets database (SEC-004: a
// live credential for the user's whole Toggl account is not data to
// retain for an account that can never use it; the status-only mirror in
// users/{uid}.toggl stays, tombstoned with the rest). A physical purge is
// an operator-run migration (migrate-purge-deleted-accounts.ts), never
// this trigger.
//
// failurePolicy makes a failed delivery retry, and every step is
// idempotent: deletedAt is written only where it is absent, so a
// redelivery never moves a timestamp. Rules allow one profile per account
// (SEC-032), but accounts from before that cap may hold more, so the
// profile pass pages by document id (the tombstone does not change the
// query, so a limit-only loop would never advance).
const PROFILE_TOMBSTONE_PAGE = 100;

async function deleteTogglCredential(uid: string): Promise<void> {
  // The secrets database (SEC-004); deleting a missing document is a
  // no-op, so a redelivery converges.
  const {getFirestore} = loadFirestore();
  await getFirestore("secrets").doc(`togglTokens/${uid}`).delete();
}

async function tombstoneUser(uid: string): Promise<void> {
  const {FieldValue, getFirestore} = loadFirestore();
  const db = getFirestore();
  const userRef = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const user = await tx.get(userRef);
    if (user.get("deletedAt") !== undefined) return;
    tx.set(userRef, {uid, deletedAt: FieldValue.serverTimestamp()}, {merge: true});
  });
}

async function tombstoneProfiles(uid: string): Promise<void> {
  const {FieldPath, FieldValue, getFirestore} = loadFirestore();
  const db = getFirestore();
  let after: QueryDocumentSnapshot | undefined;
  for (;;) {
    let query = db.collection("profiles")
      .where("uid", "==", uid)
      .orderBy(FieldPath.documentId())
      .limit(PROFILE_TOMBSTONE_PAGE);
    if (after !== undefined) query = query.startAfter(after);
    const page = await query.get();
    if (!page.empty) {
      // A freed username's marker may now belong to another account, so a
      // marker is removed only while it still names this uid.
      const markers = await db.getAll(
        ...page.docs.map((profile) => db.collection("profileDiscovery").doc(profile.id)),
      );
      const batch = db.batch();
      let ops = 0;
      page.docs.forEach((profile, index) => {
        if (profile.get("deletedAt") === undefined) {
          batch.set(profile.ref, {deletedAt: FieldValue.serverTimestamp()}, {merge: true});
          ops += 1;
        }
        const marker = markers[index];
        if (marker.exists && marker.get("uid") === uid) {
          batch.delete(marker.ref);
          ops += 1;
        }
      });
      if (ops > 0) await batch.commit();
    }
    if (page.size < PROFILE_TOMBSTONE_PAGE) break;
    after = page.docs[page.size - 1];
  }
}

if (shouldExport("deleteUserDocument")) {
  const functions = loadV1();
  const {getFirestore} = loadFirestore();
  const {AUTH_TRIGGER_MAX_INSTANCES, FUNCTIONS_RUNTIME_SERVICE_ACCOUNT} = loadRuntime();
  exports.deleteUserDocument = functions
    .region("europe-west1")
    .runWith({
      serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
      failurePolicy: true,
      maxInstances: AUTH_TRIGGER_MAX_INSTANCES,
    })
    .auth.user()
    .onDelete(async (user) => {
      // Tombstone FIRST, credential second: activateConnection re-checks the
      // tombstone inside its activation transaction (and after repair writes)
      // and removes any staged credential, so any credential that lands after
      // this delete step is written by a call that will see the already-set
      // tombstone and remove it (review F4 — the reverse order left a race
      // where a still-valid ID token could strand a live credential on a
      // deleted account).
      await tombstoneUser(user.uid);
      // Each cleanup must run even if another subsystem is temporarily down,
      // and retries converge both. The sharing setting is kept like every
      // other document: tombstoning the profile withdraws consent through the
      // projection trigger (withdrawOwner deletes every sharedWorkOwners row
      // the account has), so deleting the setting removed data without
      // changing what anyone can see.
      const cleanup = await Promise.allSettled([
        tombstoneProfiles(user.uid),
        deleteTogglCredential(user.uid),
        getFirestore("secrets").recursiveDelete(getFirestore("secrets").doc(`timeTrackingTokens/${user.uid}`)),
        getFirestore("secrets").recursiveDelete(getFirestore("secrets").doc(`liveActivityDevices/${user.uid}`)),
      ]);
      const failures = cleanup.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "Account deletion cleanup failed.");
      }
      return null;
    });
}

if (
  shouldExport("syncbooksharingprojection") ||
  shouldExport("syncsharingsettingprojection") ||
  shouldExport("syncsharingaccountprojection")
) {
  const projection = require("./catalogProjection") as typeof import("./catalogProjection");
  if (shouldExport("syncbooksharingprojection")) {
    exports.syncbooksharingprojection = projection.syncbooksharingprojection;
  }
  if (shouldExport("syncsharingsettingprojection")) {
    exports.syncsharingsettingprojection = projection.syncsharingsettingprojection;
  }
  if (shouldExport("syncsharingaccountprojection")) {
    exports.syncsharingaccountprojection = projection.syncsharingaccountprojection;
  }
}

if (shouldExport("admin")) exports.admin = require("./admin");
if (shouldExport("auth")) exports.auth = require("./appleAuth");
if (shouldExport("booksapi")) exports.booksapi = require("./booksapi");
if (shouldExport("catalog")) exports.catalog = require("./catalogEndpoints");
if (shouldExport("telemetry")) exports.telemetry = require("./telemetry");
if (shouldExport("timetracking")) {
  if (isExactSubtarget("timetracking", "syncqueue")) {
    exports.timetracking = require("./timeTrackingSyncQueue");
  } else if (targetKnown && target !== undefined && target !== "timetracking") {
    exports.timetracking = require("./timeTracking");
  } else {
    exports.timetracking = {
      ...require("./timeTracking"),
      ...require("./timeTrackingSyncQueue"),
    };
  }
}
if (shouldExport("liveactivity")) {
  if (isExactSubtarget("liveactivity", "sync")) {
    exports.liveactivity = require("./liveActivitySync");
  } else if (targetKnown && target !== undefined && target !== "liveactivity") {
    exports.liveactivity = require("./liveActivity");
  } else {
    exports.liveactivity = {
      ...require("./liveActivity"),
      ...require("./liveActivitySync"),
    };
  }
}
if (shouldExport("publicweb")) {
  exports.publicweb = (require("./publicWeb") as typeof import("./publicWeb")).publicweb;
}
