// Deletes timerWriteVersion from configuration/timeTracking. The field chose
// between the v1 and v2 timer writers; the v1 writer is retired, nothing reads
// it, and decodeTimerControls accepts and ignores it. threeggleEnabled, the
// Threeggle kill switch, is kept as it is. A malformed document crashes; an
// absent one has nothing to delete.
//
// Run it only after every device has loaded the release that stopped
// reading the field, not merely after that release is deployed. The
// released bundle before it (66e0232) requires timerWriteVersion in
// decodeTimerControls and stops rendering timers without it, and it has no
// update handover: an installed app kept in memory runs it until the page
// loads again (a relaunch or a reload, which its network-first worker
// answers with the new release). No device reports its release, so
// nothing here can prove the gate: the operator confirms it, as in step 3 of
// docs/time-tracking-release.md, by opening and reloading the app on every
// participating device. The field is harmless meanwhile.
//
//   node scripts/migrations/migrate-retire-timer-write-version.ts                 # emulator dry-run
//   node scripts/migrations/migrate-retire-timer-write-version.ts --apply         # emulator apply
//   node scripts/migrations/migrate-retire-timer-write-version.ts --prod          # prod dry-run
//   node scripts/migrations/migrate-retire-timer-write-version.ts --prod --apply  # prod apply (typed confirm)
import { FieldValue } from 'firebase-admin/firestore';
import { parseFlags, connect } from '../../migrate-lib.ts';
import { decodeTimerControls } from '../../shared/timeTracking.ts';

const flags = parseFlags(process.argv.slice(2));
if (flags.rest.length > 0) throw new Error(`unexpected arguments: ${flags.rest.join(' ')}`);
const { db } = await connect({ ...flags, confirmWrite: flags.apply });

const ref = db.doc('configuration/timeTracking');
const snapshot = await ref.get();
if (!snapshot.exists) {
  console.log('configuration/timeTracking is absent: nothing to retire');
} else if (!Object.hasOwn(snapshot.data()!, 'timerWriteVersion')) {
  decodeTimerControls(snapshot.data());
  console.log('configuration/timeTracking has no timerWriteVersion: already retired');
} else {
  const controls = decodeTimerControls(snapshot.data());
  console.log(
    `${flags.apply ? 'RETIRE' : 'DRY'} configuration/timeTracking timerWriteVersion=${JSON.stringify(snapshot.get('timerWriteVersion'))} threeggleEnabled=${controls.threeggleEnabled} (kept)`,
  );
  if (flags.apply) {
    await db.runTransaction(async (tx) => {
      const current = await tx.get(ref);
      if (!current.exists || !Object.hasOwn(current.data()!, 'timerWriteVersion'))
        throw new Error('configuration/timeTracking changed during migration');
      decodeTimerControls(current.data());
      tx.update(ref, { timerWriteVersion: FieldValue.delete() });
    });
    console.log('timerWriteVersion deleted');
  } else {
    console.log('dry run, nothing written');
  }
}
