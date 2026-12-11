import {
  orderBy,
  query,
  Timestamp,
  where,
  type DocumentData,
  type DocumentReference,
  type Query,
} from 'firebase/firestore';

// The 'reading' sessions one reader created since `since`, newest first:
// what Database.getRecentReadingSessions listens to for /to-read's daily
// budget. `updates` is the updates collection group and `owner` the
// reader's users/{uid} doc. Its own module, free of the app's Firestore
// instance, so the emulator rules test (tests/reading-plan-rules.test.ts)
// runs this exact query. The rule on updates needs only the owner filter;
// the shape rides the existing owner+type+createdAt-descending
// collection-group index.
export function recentReadingQuery(
  updates: Query<DocumentData>,
  owner: DocumentReference,
  since: Date,
): Query<DocumentData> {
  return query(
    updates,
    where('owner', '==', owner),
    where('type', '==', 'reading'),
    where('createdAt', '>=', Timestamp.fromDate(since)),
    orderBy('createdAt', 'desc'),
  );
}
