import { derived } from 'svelte/store';
import { auth } from './firebase/auth.ts';
import { Database } from './firebase/db.ts';
import { createProfilePublisher, wholeSnapshots, type ProfileInputs } from './utils/profilePublisher.ts';
import {
  clearProfileStale,
  markProfileStaleDaily,
  onProfileChangeLanded,
  onProfilePublishingReleased,
  profilePublishingHeld,
  profileStaleMark,
} from './utils/profileStale.ts';
import { profileInputsConfirmed, readingDayEnd } from './utils/stats.ts';

// The publisher (utils/profilePublisher.ts) bound to the app: the same four
// listeners /me publishes from, held open only for the length of a pass.

// A mark left by an earlier visit is published once the launch is over.
const LAUNCH_DELAY_MS = 5_000;
// One write reaches the library through several listeners, a task apart
// (a session and its book's totals). A look waits for all of them.
const GATHER_MS = 250;

export function startProfilePublishing(uid: string): () => void {
  const inputs = derived(
    [
      Database.getAllBooks(uid),
      Database.getAllReadingSessions(uid),
      Database.getAuthors(),
      Database.getMyProfile(uid),
      Database.getAllBooksState(uid),
      Database.getReadingHistoryState(uid),
      Database.getAuthorsState(),
      Database.getMyProfileState(uid),
    ],
    ([books, sessions, authors, profile, ...states]): ProfileInputs => ({
      books,
      sessions,
      authors,
      profile,
      confirmed: profileInputsConfirmed(states),
    }),
  );

  const profile = derived(
    [Database.getMyProfile(uid), Database.getMyProfileState(uid)],
    ([value, state]) => ({ value, confirmed: profileInputsConfirmed([state]) }),
  );

  const publisher = createProfilePublisher({
    mark: () => profileStaleMark(uid),
    clear: (covered) => clearProfileStale(uid, covered),
    held: profilePublishingHeld,
    watchProfile: (listener) => wholeSnapshots(profile.subscribe, ({ value, confirmed }) => listener(value, confirmed)),
    watch: (listener) => wholeSnapshots(inputs.subscribe, listener, (run) => {
      setTimeout(run, GATHER_MS);
    }),
    publish: (username, payload) => Database.updateProfile({ userId: uid, username, edits: {}, payload }),
    now: () => new Date(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  });

  const request = () => {
    if (!navigator.onLine || auth.currentUser?.uid !== uid) return;
    markProfileStaleDaily(uid, readingDayEnd(new Date()).toISOString());
    publisher.request();
  };
  // A phone keeps the app in memory for days: coming back to it is a
  // launch as far as a leftover mark and the day's first look go.
  const resumed = () => {
    if (document.visibilityState === 'visible') request();
  };
  const stopLanded = onProfileChangeLanded((changed) => {
    if (changed === uid) request();
  });
  const stopReleased = onProfilePublishingReleased(request);
  window.addEventListener('online', request);
  document.addEventListener('visibilitychange', resumed);
  const launch = setTimeout(request, LAUNCH_DELAY_MS);

  return () => {
    clearTimeout(launch);
    document.removeEventListener('visibilitychange', resumed);
    window.removeEventListener('online', request);
    stopReleased();
    stopLanded();
    publisher.stop();
  };
}
