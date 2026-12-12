// Read-only check before deleting the legacy Toggl timer functions (see
// toggl-v1-retirement.ts). Scans every book, timer lifecycle and legacy
// togglQueue row; prints one line per finding and a verdict. Never writes.
//
//   node toggl-v1-audit.ts            # emulator
//   node toggl-v1-audit.ts --prod     # production (read-only)
import { parseFlags, connect } from './migrate-lib.ts';
import { auditTogglV1 } from './toggl-v1-retirement.ts';
import type { StoredDoc } from './toggl-v1-retirement.ts';

const flags = parseFlags(process.argv.slice(2));
const { db } = await connect(flags);
const scan = async (group: string): Promise<StoredDoc[]> =>
  (await db.collectionGroup(group).get()).docs.map((doc) => ({ path: doc.ref.path, data: doc.data() }));
const [books, lifecycles, queueRows] = await Promise.all([
  scan('books'),
  scan('timerLifecycle'),
  scan('togglQueue'),
]);
const { findings, safe } = auditTogglV1(books, lifecycles, queueRows);
for (const f of findings) console.log(`${f.cls}\t${f.path}\t${f.detail}`);
console.log(`scanned books=${books.length} lifecycles=${lifecycles.length} togglQueue=${queueRows.length}`);
console.log(safe ? 'SAFE: no v1 timer state remains' : 'BLOCKED: v1 timer state remains; keep the v1 functions');
