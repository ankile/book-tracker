import { derived } from 'svelte/store';
import { auth } from './firebase/auth.ts';
import { Database } from './firebase/db.ts';
import { createProfilePublisher, wholeSnapshots, type ProfileInputs } from './utils/profilePublisher.ts';
import {
  clearProfileStale,
  markProfileStaleDaily,
  markProfileStaleForZones,
  onProfileChangeLanded,
  onProfilePublishingReleased,
  profilePublishingHeld,
  profileStaleMark,
} from './utils/profileStale.ts';
import { readingDayEndIn, type ReadingZone } from './utils/readingZones.ts';
import { profileInputsConfirmed } from './utils/stats.ts';

// The publisher (utils/profilePublisher.ts) bound to the app: the same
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
      Database.getReadingZones(uid),
      Database.getMyProfile(uid),
      Database.getAllBooksState(uid),
      Database.getReadingHistoryState(uid),
      Database.getAuthorsState(),
      Database.getReadingZonesState(uid),
      Database.getMyProfileState(uid),
    ],
    ([books, sessions, authors, zones, profile, ...states]): ProfileInputs => ({
      books,
      sessions,
      authors,
      zones,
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

  // The reader's zone list, once it has loaded.
  let zones: ReadingZone[] | undefined;
  let launched = false;
  const request = () => {
    if (!navigator.onLine || auth.currentUser?.uid !== uid) return;
    // The reader's reading day, not this device's: the mark rolls over
    // when the statistics it stands for do.
    if (zones !== undefined) markProfileStaleDaily(uid, readingDayEndIn(new Date(), zones).toISOString());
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
  // The reader's zone list, watched on every page: a write that changes
  // the statistics compares this device's zone with it (the zone ledger in
  // db.ts), and the day's mark is dated by it. A list this device has not
  // published with moves the days, so it is a mark of its own, served at
  // once; one that arrives or changes after the launch re-dates the day's.
  const stopZones = Database.getReadingZones(uid).subscribe((list) => {
    zones = list;
    if (list === undefined) return;
    if (markProfileStaleForZones(uid, JSON.stringify(list)) || launched) request();
  });
  window.addEventListener('online', request);
  document.addEventListener('visibilitychange', resumed);
  const launch = setTimeout(() => {
    launched = true;
    request();
  }, LAUNCH_DELAY_MS);

  return () => {
    clearTimeout(launch);
    document.removeEventListener('visibilitychange', resumed);
    window.removeEventListener('online', request);
    stopZones();
    stopReleased();
    stopLanded();
    publisher.stop();
  };
}
