import { FirebaseError } from 'firebase/app';
import {
  arrayRemove,
  collection,
  doc,
  getDocsFromServer,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type Query,
  type Transaction,
  type WriteBatch,
} from 'firebase/firestore';
import type { Profile, ProfileLink, ProfilePayload } from '../interfaces/profile.ts';

// Edits of an existing profile from /me. The profile this device holds may
// be a cached copy behind one another device changed (made it private,
// added a link), so an edit writes only what the user changed in it and
// never echoes the rest back from that copy. db.ts delegates here; the
// rules suite runs these same functions against the emulator.

// The Firestore operations these writes use: db.ts binds them to the app's
// instance, the rules suite to an emulator one.
export interface ProfileWriteStore {
  document(path: string, ...pathSegments: string[]): DocumentReference;
  batch(): WriteBatch;
  transaction<T>(update: (tx: Transaction) => Promise<T>): Promise<T>;
  ownerQuery(userId: string): Query;
}

export function createProfileWriteStore(firestore: Firestore): ProfileWriteStore {
  return {
    document: (path, ...pathSegments) => doc(firestore, path, ...pathSegments),
    batch: () => writeBatch(firestore),
    transaction: (update) => runTransaction(firestore, update),
    ownerQuery: (userId) => query(collection(firestore, 'profiles'), where('uid', '==', userId)),
  };
}

// What one save changes. Absent means "not changed": that field is left as
// the server has it.
export interface ProfileEdits {
  givenName?: string;
  familyName?: string;
  isPublic?: boolean;
  // Removes this one handle (arrayRemove), so a handle another device added
  // meanwhile survives; links are only ever added the same way
  // (addProfileLink, arrayUnion).
  removeLink?: ProfileLink;
}

export interface ProfileUpdate {
  userId: string;
  username: string;
  edits: ProfileEdits;
  // Fresh stats from server-confirmed inputs, else null: the update then
  // leaves the server's stats alone (profileEditPayload).
  payload: ProfilePayload | null;
  // Unpublishing takes the search marker with it.
  removeDiscovery?: boolean;
}

export interface ProfileRename {
  userId: string;
  oldUsername: string;
  newUsername: string;
  // Only the names can change in the same save as the slug.
  edits: Pick<ProfileEdits, 'givenName' | 'familyName'>;
  payload: ProfilePayload | null;
}

// The decoder the caller uses for a profile read from the server; db.ts
// wraps it so a schema violation is surfaced before it is rethrown.
export type ProfileDecoder = (username: string, data: unknown, path: string) => Profile;

export interface ProfileNames {
  givenName: string;
  familyName: string;
}

// What a save makes of the form's fields (saveProfile): a slug is
// trimmed and lower-cased, a name trimmed, its runs of whitespace joined
// and capped at 50 characters.
export function profileSlugInput(slug: string): string {
  return slug.trim().toLowerCase();
}
export function profileNameInput(name: string): string {
  return name.trim().replace(/\s+/g, ' ').slice(0, 50);
}

// The names a save writes: those that differ from the latest profile this
// device has (its listener's last snapshot). Diffing against what the form
// was seeded with instead would drop a name the user typed back after
// another device changed it: "Saved", with nothing written.
export function changedNames(
  latest: ProfileNames,
  chosen: ProfileNames,
): Pick<ProfileEdits, 'givenName' | 'familyName'> {
  return {
    ...(chosen.givenName === latest.givenName ? {} : { givenName: chosen.givenName }),
    ...(chosen.familyName === latest.familyName ? {} : { familyName: chosen.familyName }),
  };
}

// The form's names once a new profile snapshot arrives. A name the user
// has not edited (one a save would make the previous snapshot's) follows
// the new one, so the form shows what the server has and a save leaves it
// alone; a name being edited keeps what the user typed. Compared as a save
// would write them: a stray space must not keep a stale name that a save
// would then write over another device's.
export function followServerNames(
  form: ProfileNames,
  previous: ProfileNames,
  latest: ProfileNames,
): ProfileNames {
  return {
    givenName: profileNameInput(form.givenName) === previous.givenName ? latest.givenName : form.givenName,
    familyName: profileNameInput(form.familyName) === previous.familyName ? latest.familyName : form.familyName,
  };
}

// What the /me form edits: the names and the slug (username).
export interface ProfileForm extends ProfileNames {
  slug: string;
}

// The slug offered before a profile exists: the email prefix in the slug
// charset.
export function defaultProfileSlug(emailPrefix: string): string {
  return emailPrefix.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 30);
}

// What an untouched form shows for a profile snapshot. No profile yet
// (null): no names and the default slug, so that a profile arriving later
// (a cached "none" the server then contradicts) replaces the default.
export function profileFormOf(
  profile: Pick<Profile, 'givenName' | 'familyName' | 'username'> | null,
  defaultSlug: string,
): ProfileForm {
  return profile === null
    ? { givenName: '', familyName: '', slug: defaultSlug }
    : { givenName: profile.givenName, familyName: profile.familyName, slug: profile.username };
}

// The form, and the snapshot form it now follows, once a new profile
// snapshot arrives: the names as followServerNames moves them, and the
// slug the same way. A slug a save would leave as the previous snapshot
// had it follows the new one, so a save neither renames the profile back
// to a slug another device moved it from nor renames it to the default; a
// slug being edited keeps what the user typed. A profile that is gone
// (null: deleted on this device or another) moves nothing: the form keeps
// its values for a new profile, and still follows the last snapshot.
export function followServerProfile(
  form: ProfileForm,
  previous: ProfileForm,
  profile: Pick<Profile, 'givenName' | 'familyName' | 'username'> | null,
  defaultSlug: string,
): { form: ProfileForm; previous: ProfileForm } {
  if (profile === null) return { form, previous };
  const latest = profileFormOf(profile, defaultSlug);
  return {
    form: {
      ...followServerNames(form, previous, latest),
      slug: profileSlugInput(form.slug) === previous.slug ? latest.slug : form.slug,
    },
    previous: latest,
  };
}

export function profileGoneError(username: string): Error {
  return new Error(`The profile "${username}" no longer exists; reload the page before changing it.`);
}

// The document fields one save writes. updatedAt is server-pinned: the
// shared sitemap publishes it as <lastmod>.
export function profileEditFields(edits: ProfileEdits): DocumentData {
  return {
    ...(edits.givenName === undefined ? {} : { givenName: edits.givenName }),
    ...(edits.familyName === undefined ? {} : { familyName: edits.familyName }),
    ...(edits.isPublic === undefined ? {} : { public: edits.isPublic }),
    ...(edits.removeLink === undefined ? {} : { links: arrayRemove(edits.removeLink) }),
    updatedAt: serverTimestamp(),
  };
}

// The rules refuse a get of a missing profile (resource is null), and an
// update of one is evaluated as a create, which the partial data fails:
// both read as permission-denied, which /me would report as a taken name.
// The owner query is allowed and answers "gone" honestly.
async function ownsProfileOnServer(firestore: ProfileWriteStore, userId: string, username: string): Promise<boolean> {
  const owned = await getDocsFromServer(firestore.ownerQuery(userId));
  return owned.docs.some((profileDoc) => profileDoc.id === username);
}

// A field-level update in both cases, so a profile deleted on another
// device is never recreated: with fresh stats it writes them too (whole
// maps and lists, replacing the server's), without them it leaves the
// server's alone. The rules validate the merged document. The ownership
// record rides along, so a profile from before the record existed
// converges on the next stats sync. Works offline: the update is queued,
// and a refusal is explained once the server answers.
export async function updateProfile(
  firestore: ProfileWriteStore,
  { userId, username, edits, payload, removeDiscovery = false }: ProfileUpdate,
): Promise<void> {
  const batch = firestore.batch();
  batch.update(firestore.document('profiles', username), { ...profileEditFields(edits), ...payload });
  batch.set(firestore.document('profileOwners', userId), { username });
  if (removeDiscovery) batch.delete(firestore.document('profileDiscovery', username));
  await batch.commit().catch(async (error: unknown) => {
    if (
      error instanceof FirebaseError && error.code === 'permission-denied'
      && !(await ownsProfileOnServer(firestore, userId, username))
    ) {
      throw profileGoneError(username);
    }
    throw error;
  });
}

// Changing the username moves the doc (the username IS the doc id): the new
// doc is created and the old one deleted in one commit, so the profile is
// never gone or doubled. A taken new username rejects the whole commit
// (the create evaluates as an update of someone else's doc), which /me
// reports inline.
//
// The new doc needs every field, and the copy this device holds may be
// behind, so a transaction reads the server's copy of the old doc and its
// search marker, and the new doc carries all of it over except what this
// save changes: the slug, the edited names, and the stats when fresh ones
// came from server-confirmed inputs. That needs the network; offline it
// fails and says so.
export async function renameProfile(
  firestore: ProfileWriteStore,
  decode: ProfileDecoder,
  { userId, oldUsername, newUsername, edits, payload }: ProfileRename,
): Promise<void> {
  if (!(await ownsProfileOnServer(firestore, userId, oldUsername))) throw profileGoneError(oldUsername);
  const oldRef = firestore.document('profiles', oldUsername);
  const oldMarker = firestore.document('profileDiscovery', oldUsername);
  await firestore.transaction(async (tx) => {
    const published = await tx.get(oldRef);
    if (!published.exists()) throw profileGoneError(oldUsername);
    const discoverable = (await tx.get(oldMarker)).exists();
    const server = decode(oldUsername, published.data(), published.ref.path);
    tx.set(firestore.document('profiles', newUsername), {
      uid: userId,
      public: server.public,
      givenName: server.givenName,
      familyName: server.familyName,
      links: server.links,
      stats: server.stats,
      records: server.records,
      years: server.years,
      days: server.days,
      ...profileEditFields(edits),
      ...payload,
    });
    tx.delete(oldRef);
    tx.set(firestore.document('profileOwners', userId), { username: newUsername });
    if (discoverable) {
      tx.set(firestore.document('profileDiscovery', newUsername), {
        uid: userId,
        createdAt: serverTimestamp(),
      });
    }
    // Always clear the old marker: a no-op when it is absent.
    tx.delete(oldMarker);
  });
}
