import { collection, doc, getDocFromServer, onSnapshot, query } from 'firebase/firestore';
import { db } from './db.ts';
import { createResumeMonitor, launchReport, markLaunch } from '../launch-timing.ts';

// Surfaced next to the subscription diagnostics (db.ts loads
// diagnosticSnapshot.ts, which defines window.bookTrackerDiagnostics, before
// this module runs): window.bookTrackerDiagnostics.launch().
const diagnostics = (window as Window & { bookTrackerDiagnostics?: object }).bookTrackerDiagnostics;
if (diagnostics === undefined) throw new Error('bookTrackerDiagnostics is not installed.');
Object.assign(diagnostics, { launch: launchReport });

// How long the app must have been in the background before a return to the
// foreground is measured: shorter switches rarely drop the live channel.
const RESUME_MIN_HIDDEN_MS = 30_000;

// Marks the first books snapshot (from the local cache or the server) and the
// first one the server has confirmed. The query is the books store's own
// (Database.getAllBooks), so Firestore serves both listeners from one target:
// no extra reads and no second stream. It stops once the server has
// answered.
//
// On each return to the foreground after RESUME_MIN_HIDDEN_MS, it times a
// server read of the user document over the same live channel: how long
// after resume the app could have had fresh data. A channel that stalls
// after resume shows up as a sample left 'pending' or a long serverMs. One
// document read per measured resume.
export function startLaunchProbe(userId: string): () => void {
  let stopBooks: (() => void) | undefined = onSnapshot(
    query(collection(db, 'users', userId, 'books')),
    { includeMetadataChanges: true },
    (snapshot) => {
      markLaunch('books-first', { fromCache: snapshot.metadata.fromCache });
      if (snapshot.metadata.fromCache) return;
      markLaunch('books-server');
      stopBooks?.();
      stopBooks = undefined;
    },
  );

  const onVisibility = createResumeMonitor(
    () => getDocFromServer(doc(db, 'users', userId)).then(() => undefined),
    () => performance.now(),
    RESUME_MIN_HIDDEN_MS,
  );
  const onVisibilityChange = () => onVisibility(document.visibilityState);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    stopBooks?.();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
