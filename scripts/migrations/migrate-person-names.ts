// Person-name-parts migration: person author docs get explicit
// givenName/familyName, prefilled by the last-token split of the stored
// name. The split is the same prefill the entry form now shows, so any
// "Le Guin"-style corrections are made afterward in the /authors edit
// modal — this script only makes the parts exist.
//
// Policy table:
//
//   kind 'person', familyName present     -> skip (migrated; never
//                                            rewritten, edits are truth)
//   kind 'person', familyName missing     -> split name: last token ->
//                                            familyName, rest ->
//                                            givenName (omitted when
//                                            empty — mononyms)
//   kind 'entity' / 'placeholder'         -> skip (no parts by design)
//   kind missing/invalid                  -> crash (run
//                                            migrate-author-ids.ts first)
//   doc updatedAt                         -> never written
//
// Idempotent: a clean re-run writes 0 ops.
//
//   node scripts/migrations/migrate-person-names.ts                    # emulator dry-run
//   node scripts/migrations/migrate-person-names.ts --apply            # emulator apply
//   node scripts/migrations/migrate-person-names.ts --prod             # prod dry-run
//   node scripts/migrations/migrate-person-names.ts --prod --apply     # prod apply (typed confirm)
import { parseFlags, connect, batcher } from '../../migrate-lib.ts';
import { AUTHOR_KINDS, splitPersonName } from '../../src/lib/utils/authors.ts';

const flags = parseFlags(process.argv.slice(2));
const { db } = await connect({ ...flags, confirmWrite: flags.apply });
const writes = batcher(db, { apply: flags.apply });
const tag = flags.apply ? 'UPDATE' : 'DRY';

let backfilled = 0;
const users = await db.collection('users').get();
for (const user of users.docs) {
  const authorDocs = await user.ref.collection('authors').get();
  for (const authorDoc of authorDocs.docs) {
    const a = authorDoc.data();
    if (!AUTHOR_KINDS.includes(a.kind)) throw new Error(`author doc without valid kind (run migrate-author-ids.ts first): ${authorDoc.ref.path}`);
    if (a.kind !== 'person' || a.familyName !== undefined) continue;

    const { givenName, familyName } = splitPersonName(a.name);
    const patch = givenName === '' ? { familyName } : { givenName, familyName };
    console.log(`${tag} ${authorDoc.ref.path} [${a.name}] -> given [${givenName}] family [${familyName}]`);
    await writes.update(authorDoc.ref, patch);
    backfilled += 1;
  }
}

await writes.flush();
console.log(`${backfilled} person docs backfilled, ${writes.count()} total ops ${flags.apply ? 'applied' : '(dry run, nothing written)'}`);
