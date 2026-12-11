import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { arrayRemove, serverTimestamp } from 'firebase/firestore';
import {
  changedNames, defaultProfileSlug, followServerNames, followServerProfile, profileEditFields, profileFormOf, profileNameInput, profileSlugInput, settleSavedField, type ProfileEdits,
} from '../src/lib/firebase/profileWrites.ts';

// The rules suite re-implements the client's profile batches by hand; it
// cannot notice when db.ts stops sending the batch the rules expect. This
// pins the batches structurally: every profile create/update/rename/delete
// moves the ownership record, and every profile write server-pins
// updatedAt.

function find(node: ts.Node, predicate: (n: ts.Node) => boolean, out: ts.Node[] = []): ts.Node[] {
  if (predicate(node)) out.push(node);
  node.forEachChild((child) => {
    find(child, predicate, out);
  });
  return out;
}

type Callable = ts.MethodDeclaration | ts.FunctionDeclaration;

async function loadSource(path: string): Promise<{ source: ts.SourceFile; method: (name: string) => Callable }> {
  const text = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const callables = find(source, (n) => ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) as Callable[];
  return {
    source,
    method: (name) => {
      const found = callables.filter((m) => m.name?.getText(source) === name);
      assert.equal(found.length, 1, `exactly one method ${name}`);
      return found[0];
    },
  };
}

const loadDatabase = () => loadSource('src/lib/firebase/db.ts');
const loadProfileWrites = () => loadSource('src/lib/firebase/profileWrites.ts');

// Calls of the form batch.<verb>(<ref>, ...) inside a method, where <ref>
// is doc(db, '<collection>', ...) or firestore.document('<collection>', ...)
// inline or a const bound to such a call in the same method; keyed by
// collection and verb.
function batchWrites(source: ts.SourceFile, method: Callable): { collection: string; verb: string; args: ts.Expression[] }[] {
  const isDocCall = (n: ts.Node): n is ts.CallExpression =>
    ts.isCallExpression(n) && ['doc', 'firestore.document'].includes(n.expression.getText(source));
  const collectionOf = (target: ts.CallExpression): string => {
    const collection = target.arguments[target.expression.getText(source) === 'doc' ? 1 : 0];
    return ts.isStringLiteral(collection) ? collection.text : collection.getText(source);
  };
  const bound = new Map<string, string>();
  for (const declaration of find(method, (n) => ts.isVariableDeclaration(n)) as ts.VariableDeclaration[]) {
    if (declaration.initializer && isDocCall(declaration.initializer) && ts.isIdentifier(declaration.name)) {
      bound.set(declaration.name.text, collectionOf(declaration.initializer));
    }
  }
  const resolve = (ref: ts.Expression): string | null => {
    if (isDocCall(ref)) return collectionOf(ref);
    if (ts.isIdentifier(ref)) return bound.get(ref.text) ?? null;
    return null;
  };
  return (find(method, (n) => ts.isCallExpression(n)) as ts.CallExpression[])
    .filter((call) => ts.isPropertyAccessExpression(call.expression)
      && ['set', 'delete', 'update'].includes(call.expression.name.text)
      && call.arguments.length > 0
      && resolve(call.arguments[0]) !== null)
    .map((call) => ({
      collection: resolve(call.arguments[0])!,
      verb: (call.expression as ts.PropertyAccessExpression).name.text,
      args: [...call.arguments],
    }));
}

test('every profile batch moves the ownership record the rules require', async () => {
  const { source, method } = await loadDatabase();
  const edits = await loadProfileWrites();
  for (const [file, name, profileVerb] of [
    [{ source, method }, 'createProfile', 'set'],
    [edits, 'updateProfile', 'update'],
    [edits, 'renameProfile', 'set'],
  ] as const) {
    const writes = batchWrites(file.source, file.method(name));
    const record = writes.filter((w) => w.collection === 'profileOwners' && w.verb === 'set');
    assert.equal(record.length, 1, `${name} sets profileOwners once`);
    assert.match(record[0].args[1].getText(file.source), /^\{ username(: \w+)? \}$/, `${name} writes exactly { username }`);
    assert.ok(writes.some((w) => w.collection === 'profiles' && w.verb === profileVerb), `${name} writes the profile in the same batch`);
    assert.ok(!file.method(name).getText(file.source).includes('setDoc('), `${name} uses a batch, never a lone setDoc`);
  }
  // An edit of an existing profile never sets it: a set of a profile
  // deleted on another device would recreate it.
  assert.deepEqual(
    batchWrites(edits.source, edits.method('updateProfile')).filter((w) => w.collection === 'profiles').map((w) => w.verb),
    ['update'],
  );
  const deletion = batchWrites(source, method('deleteProfile'));
  assert.deepEqual(
    deletion.map((w) => `${w.verb} ${w.collection}`).sort(),
    ['delete profileDiscovery', 'delete profileOwners', 'delete profiles'],
  );
  // The rename deletes the old profile and its old marker, and the record
  // names the new username.
  const rename = batchWrites(edits.source, edits.method('renameProfile'));
  assert.ok(rename.some((w) => w.collection === 'profiles' && w.verb === 'delete'));
  assert.ok(rename.filter((w) => w.collection === 'profileDiscovery' && w.verb === 'delete').length === 1);
  const renameRecord = rename.find((w) => w.collection === 'profileOwners')!;
  assert.equal(renameRecord.args[1].getText(edits.source), '{ username: newUsername }');
});

test('profile writes server-pin updatedAt', async () => {
  const { source, method } = await loadDatabase();
  for (const name of ['createProfile', 'addProfileLink']) {
    const text = method(name).getText(source);
    assert.ok(!text.includes('Timestamp.now()'), `${name} must not stamp updatedAt with the device clock`);
    assert.match(text, /updatedAt: serverTimestamp\(\)/, `${name} writes updatedAt: serverTimestamp()`);
  }
  // Edits of an existing profile stamp it through profileEditFields (its
  // value is checked below); the rules suite runs them against the rules.
  const edits = await loadProfileWrites();
  for (const name of ['updateProfile', 'renameProfile']) {
    const text = edits.method(name).getText(edits.source);
    assert.ok(!text.includes('Timestamp.now()'), `${name} must not stamp updatedAt with the device clock`);
    assert.match(text, /\.\.\.profileEditFields\(edits\)/, `${name} writes profileEditFields(edits)`);
  }
  // The own-profile listener must tolerate the pending server timestamp.
  const listener = method('getMyProfile').getText(source);
  assert.match(listener, /profileDoc\.data\(\{ serverTimestamps: 'estimate' \}\)/);

  const sharingListener = method('getBookSharingSettings').getText(source);
  assert.match(sharingListener, /snapshot\.data\(\{ serverTimestamps: 'estimate' \}\)/);
  const sharingWrite = method('setBookSharing').getText(source);
  assert.match(sharingWrite, /createdAt: serverTimestamp\(\)/);
  assert.match(sharingWrite, /updatedAt: serverTimestamp\(\)/);
});

// Sharing is independent of the profile: no profile write may touch the
// owner-scoped setting, in either direction.
test('book sharing stays outside every profile write', async () => {
  const { source, method } = await loadDatabase();
  for (const name of ['createProfile', 'updateProfile', 'renameProfile', 'deleteProfile']) {
    assert.doesNotMatch(method(name).getText(source), /bookSharing|'settings'/, name);
  }
  const sharing = method('setBookSharing').getText(source);
  assert.match(sharing, /updateDoc\(ref, \{ enabled, timeZone, updatedAt: serverTimestamp\(\) \}\)/);
  assert.doesNotMatch(sharing, /profileUsername/);
});

test('client caps mirror the rules literals for books', async () => {
  const rules = await readFile(new URL('../firestore.rules', import.meta.url), 'utf8');
  const shape = rules.slice(rules.indexOf('function validBookShape('));
  const body = shape.slice(0, shape.indexOf('\n    }'));
  // The exempt set of a progress update is exactly the fields the
  // transition rules and validBookProgressFields type — adding one here is
  // opening an uncapped channel (review, books face: a mutation that
  // appended a field admitted a 900 KB publisher).
  const update = rules.slice(rules.indexOf("match /users/{userId}/books/{bookId}"));
  const exempt = update.match(/affectedKeys\(\)\.hasOnly\(\[\s*([^\]]+)\]\)\s*&& validBookProgressFields\(\)/);
  assert.ok(exempt, 'the progress exemption is guarded by validBookProgressFields()');
  assert.deepEqual(
    exempt![1].split(',').map((field) => field.trim().replace(/'/g, '')).filter(Boolean).sort(),
    // lastReadAt is typed null-or-timestamp by validBookLastReadAt, and
    // activeTimerClock to its three exact keys by validBookTimerClockTransition.
    ['activeTimer', 'activeTimerClock', 'currentPage', 'currentPageUpdateId', 'finished', 'finishedAt', 'lastReadAt', 'pagesRead', 'timeRead', 'updatedAt'],
  );
  // The pre-migration author fields stay out of the allowlist.
  assert.equal(/'author'|'authors'/.test(body), false);
  // The stopping timer's queue id may not carry a path separator (SEC-040):
  // it is the stop's operation id, which v2Intent requires to be a UUID. The
  // claim must equal the timer (v2ActiveClaim).
  assert.match(rules, /after\.queueId == intent\.operationId/);
  assert.match(rules, /intent\.operationId == operationId\n\s+&& v2Id\(operationId\)/);
  const metadata = await readFile(new URL('../src/lib/utils/bookMetadata.ts', import.meta.url), 'utf8');
  const maxSubjects = Number(metadata.match(/const MAX_SUBJECTS = (\d+);/)![1]);
  assert.match(body, new RegExp(`book\\.subjects\\.size\\(\\) <= ${maxSubjects}\\b`));
  const form = await readFile(new URL('../src/lib/utils/bookForm.ts', import.meta.url), 'utf8');
  const maxIsbn = Number(form.match(/const MAX_ISBN_LENGTH = (\d+);/)![1]);
  assert.match(body, new RegExp(`book\\.isbn\\.size\\(\\) <= ${maxIsbn}\\b`));
});

// A save writes only what the user changed in it (profileWrites.ts): the
// rest of the copy this device holds may be behind another device's edits.
// The rules suite runs the writes these fields go into.
test('a profile edit writes only the fields it changes', () => {
  const stamp = serverTimestamp();
  const fieldsOf = (edits: ProfileEdits) => {
    const fields = profileEditFields(edits);
    assert.ok(stamp.isEqual(fields.updatedAt), 'every edit stamps updatedAt with the server time');
    const { updatedAt, ...rest } = fields;
    void updatedAt;
    return rest;
  };
  assert.deepEqual(fieldsOf({}), {});
  assert.deepEqual(fieldsOf({ isPublic: false }), { public: false });
  assert.deepEqual(fieldsOf({ familyName: 'Byron' }), { familyName: 'Byron' });
  assert.deepEqual(fieldsOf({ givenName: '', familyName: 'Byron' }), { givenName: '', familyName: 'Byron' });
  const link = { type: 'github' as const, value: 'ada' };
  const removal = fieldsOf({ removeLink: link });
  assert.deepEqual(Object.keys(removal), ['links']);
  assert.ok(arrayRemove(link).isEqual(removal.links), 'a removal takes out that one handle');
});

test('a profile save edits only the names that differ from the latest profile', () => {
  const latest = { givenName: 'Ada', familyName: 'Lovelace' };
  assert.deepEqual(changedNames(latest, { givenName: 'Ada', familyName: 'Lovelace' }), {});
  assert.deepEqual(changedNames(latest, { givenName: 'Ada', familyName: 'Byron' }), { familyName: 'Byron' });
  assert.deepEqual(changedNames(latest, { givenName: 'Augusta', familyName: 'Lovelace' }), { givenName: 'Augusta' });
  assert.deepEqual(changedNames(latest, { givenName: '', familyName: '' }), { givenName: '', familyName: '' });
});

// Another device renamed the profile while /me was open. The form seeded
// before that must neither write its stale names back nor show "Saved"
// for a name the user typed that the server does not have.
test('a name another device changed is followed when untouched, and written when typed back', () => {
  const seeded = { givenName: 'Ada', familyName: 'Lovelace' };
  const latest = { givenName: 'Ada', familyName: 'Byron' };
  // Untouched: the form now shows the server's name, and a save (of the
  // slug, say) writes no name.
  const untouched = followServerNames(seeded, seeded, latest);
  assert.deepEqual(untouched, latest);
  assert.deepEqual(changedNames(latest, untouched), {});
  // Being edited when the snapshot came: the typing is kept, and typing
  // back the seeded name writes it over the other device's.
  const editing = followServerNames({ givenName: 'Ada', familyName: 'Lovelac' }, seeded, latest);
  assert.deepEqual(editing, { givenName: 'Ada', familyName: 'Lovelac' });
  assert.deepEqual(changedNames(latest, { ...editing, familyName: 'Lovelace' }), { familyName: 'Lovelace' });
});

// The same for the given name, which moves on its own line.
test('a given name another device changed is followed when untouched, and kept while edited', () => {
  const seeded = { givenName: 'Ada', familyName: 'Lovelace' };
  const latest = { givenName: 'Augusta', familyName: 'Lovelace' };
  assert.deepEqual(followServerNames(seeded, seeded, latest), latest);
  assert.deepEqual(
    followServerNames({ givenName: 'Ad', familyName: 'Lovelace' }, seeded, latest),
    { givenName: 'Ad', familyName: 'Lovelace' },
  );
});

// /me renames the profile when the form's slug differs from the latest
// snapshot's username (saveProfile); these follow the form as the page's
// snapshot effect moves it.
const profile = (username: string) => ({ givenName: 'Ada', familyName: 'Lovelace', username });

test('a slug another device changed is followed when untouched, so a save does not rename it back', () => {
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  // A name edit on this device in the meantime.
  const next = followServerProfile({ ...seeded, familyName: 'Byron' }, seeded, profile('lovelace'), 'ada-l');
  assert.equal(next.form.slug, 'lovelace', 'the save updates profiles/lovelace, not a rename back to ada');
  assert.equal(next.form.familyName, 'Byron');
  assert.deepEqual(next.previous, profileFormOf(profile('lovelace'), 'ada-l'), 'the next snapshot is followed from this one');
});

// A save trims and lower-cases the slug and trims the names, so a field
// that differs from the snapshot only in that way is untouched: it follows
// another device's change instead of writing the stale value back over it.
test('a field a save would leave as the snapshot has it follows, stray spaces and capitals included', () => {
  assert.equal(profileSlugInput('  Ada-L '), 'ada-l');
  assert.equal(profileNameInput('  Ada   King '), 'Ada King');
  assert.equal(profileNameInput('x'.repeat(60)), 'x'.repeat(50));
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  const typed = { givenName: ' Ada', familyName: 'Lovelace  ', slug: 'Ada ' };
  const next = followServerProfile(typed, seeded, { givenName: 'Augusta', familyName: 'King', username: 'lovelace' }, 'ada-l');
  assert.deepEqual(next.form, { givenName: 'Augusta', familyName: 'King', slug: 'lovelace' });
  // A doubled space inside a name, which a save joins, on either line.
  const spaced = profileFormOf({ givenName: 'Ada Byron', familyName: 'Love lace', username: 'ada' }, 'ada-l');
  const doubled = { ...spaced, givenName: 'Ada  Byron', familyName: 'Love  lace' };
  assert.deepEqual(
    followServerProfile(doubled, spaced, { givenName: 'Augusta', familyName: 'King', username: 'ada' }, 'ada-l').form,
    { givenName: 'Augusta', familyName: 'King', slug: 'ada' },
  );
});

// The owner types a space to add a word ("Ada " on its way to "Ada King")
// or a capital in the slug while some other write (a stat sync, a link,
// visibility) sends a snapshot whose names and slug did not change: the
// field is left exactly as typed.
test('a snapshot that changes no field leaves a field mid-edit as typed', () => {
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  // Each field reads as the snapshot once a save trims it, so only the
  // unchanged server value keeps it from being moved.
  const typing = { givenName: 'Ada ', familyName: 'Lovelace ', slug: 'Ada' };
  assert.deepEqual(followServerProfile(typing, seeded, profile('ada'), 'ada-l').form, typing);
});

// A server value a save would not write (stored by hand, or by a client
// that did not trim): an untouched field still equals it exactly, and
// follows another device's change.
test('a field that exactly matches an unnormalised server value follows a change', () => {
  const stored = { givenName: 'Ada ', familyName: 'Love  lace', username: 'ada' };
  const seeded = profileFormOf(stored, 'ada-l');
  const next = followServerProfile(seeded, seeded, { ...stored, givenName: 'Augusta', familyName: 'King' }, 'ada-l');
  assert.equal(next.form.givenName, 'Augusta');
  assert.equal(next.form.familyName, 'King');
});

// A save reads the form, awaits the write, then shows what it wrote. In
// that round trip (long when offline) another device's family name
// arrives and the untouched field follows it; the save must not put its
// stale copy back, which the next save would write over the other device's.
test('a save resolving keeps a field a snapshot moved or the user typed on meanwhile', () => {
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  // The save reads the form: a given-name edit with a stray space.
  const typed = { ...seeded, givenName: 'Augusta ' };
  // During the write, another device's family name arrives.
  const followed = followServerProfile(typed, seeded, { ...profile('ada'), familyName: 'King' }, 'ada-l');
  assert.equal(followed.form.familyName, 'King');
  const settled = {
    givenName: settleSavedField(followed.form.givenName, typed.givenName, profileNameInput(typed.givenName)),
    familyName: settleSavedField(followed.form.familyName, typed.familyName, profileNameInput(typed.familyName)),
    slug: settleSavedField(followed.form.slug, typed.slug, profileSlugInput(typed.slug)),
  };
  assert.deepEqual(settled, { givenName: 'Augusta', familyName: 'King', slug: 'ada' });
  // The next save writes no family name back over King.
  assert.deepEqual(changedNames({ givenName: 'Augusta', familyName: 'King' }, settled), {});
  // Text typed while the save was in flight stays too.
  assert.equal(settleSavedField('Augusta Ada', 'Augusta ', 'Augusta'), 'Augusta Ada');
});

// Deleted on this device or another: the snapshot says there is no
// profile. The form keeps what it shows (a later create uses it), and a
// profile made after that is followed from the last one this form knew.
test('a profile that is gone moves nothing in the form', () => {
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  const form = { ...seeded, familyName: 'Byron' };
  const gone = followServerProfile(form, seeded, null, 'ada-l');
  assert.deepEqual(gone, { form, previous: seeded });
  const untouched = followServerProfile(seeded, seeded, null, 'ada-l');
  assert.deepEqual(untouched.form, seeded, 'no blanked names, no default slug');
});

test('a profile that arrives after a cached "no profile" replaces the default slug', () => {
  assert.equal(defaultProfileSlug('Ada.Lovelace+books'), 'ada-lovelace-books');
  const seeded = profileFormOf(null, defaultProfileSlug('ada.lovelace'));
  assert.deepEqual(seeded, { givenName: '', familyName: '', slug: 'ada-lovelace' });
  const latest = profileFormOf(profile('ada'), defaultProfileSlug('ada.lovelace'));
  assert.deepEqual(followServerProfile(seeded, seeded, profile('ada'), defaultProfileSlug('ada.lovelace')).form, latest, 'a save renames nothing');
});

test('a slug being edited keeps what the user typed when a snapshot arrives', () => {
  const seeded = profileFormOf(profile('ada'), 'ada-l');
  assert.equal(followServerProfile({ ...seeded, slug: 'countess' }, seeded, profile('lovelace'), 'ada-l').form.slug, 'countess');
  // And a slug typed before a cached "no profile" was contradicted.
  const none = profileFormOf(null, 'ada-l');
  assert.equal(followServerProfile({ ...none, slug: 'countess' }, none, profile('lovelace'), 'ada-l').form.slug, 'countess');
});
