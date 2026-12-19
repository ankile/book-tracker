import type { Author } from '../interfaces/author.ts';
import type { ProfilePayload } from '../interfaces/profile.ts';
import type { BookUpdateView } from '../interfaces/reading.ts';
import { libraryProfilePayload, type ProfileBookView } from './profilePayload.ts';
import type { ReadingZone } from './readingZones.ts';
import { profilePayloadKey, profileSyncStep } from './stats.ts';

// Keeps the published profile in step with the library from any page.
//
// Until 2026-12 only /me wrote the published copy, so a reader who logged
// sessions for eight weeks without opening /me had a public page eight
// weeks old. Now every write that changes the statistics leaves a mark
// (profileStale.ts), and this publisher runs one pass per mark: it watches
// the library until the server has confirmed it, republishes if the
// statistics differ, and stops.
//
// Firestore-free so tests can drive it; profile-publish.ts binds it to the
// app's stores.

// How long a pass waits for the server: to confirm the library, and to
// take a write. Offline, or with a dead listener, it never does: the pass
// ends, its listeners with it, and the mark stays for the next attempt.
export const CONFIRM_TIMEOUT_MS = 60_000;
// How long a pass keeps watching after its last look, for a second change
// made right after the first.
export const SETTLE_MS = 15_000;

// The published copy as the listener decoded it: its statistics are
// compared field by field (profilePayloadEqual), its name addresses the
// write.
export interface PublishedProfile {
  username: string;
}

export interface ProfileInputs {
  books: readonly ProfileBookView[] | undefined;
  sessions: readonly BookUpdateView[] | undefined;
  authors: readonly Author[] | undefined;
  // Which clock each day is read on (readingZones.ts), in order.
  zones: readonly ReadingZone[] | undefined;
  // null: this reader has no profile to publish.
  profile: PublishedProfile | null | undefined;
  // Every listener's latest snapshot came from the server
  // (profileInputsConfirmed).
  confirmed: boolean;
}

export interface ProfilePublisherDeps {
  // The stale mark (profileStale.ts): its value, or null when there is none.
  mark(): string | null;
  clear(covered: string): void;
  // /me is open and keeps the profile in step itself.
  held(): boolean;
  // The reader's own profile: one document, and whether there is anything
  // to publish at all. The library is watched only for a reader who has one.
  watchProfile(listener: (profile: PublishedProfile | null | undefined, confirmed: boolean) => void): () => void;
  // The library, with the profile.
  watch(listener: (inputs: ProfileInputs) => void): () => void;
  publish(username: string, payload: ProfilePayload): Promise<void>;
  now(): Date;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

export interface ProfilePublisher {
  // Start a pass if there is a mark and none is running.
  request(): void;
  stop(): void;
}

// A listener records its snapshot's state before it sets the data
// (ListenerStates.recordDecode), so for an instant the state vouches for
// data the snapshot is about to replace. Deliveries are passed on once the
// snapshot has landed whole: the latest value, after the current task.
export function wholeSnapshots<T>(
  subscribe: (run: (value: T) => void) => () => void,
  listener: (value: T) => void,
  defer: (run: () => void) => void = queueMicrotask,
): () => void {
  let latest: { value: T } | null = null;
  let queued = false;
  let stopped = false;
  const unsubscribe = subscribe((value) => {
    latest = { value };
    if (queued) return;
    queued = true;
    defer(() => {
      queued = false;
      if (!stopped && latest !== null) listener(latest.value);
    });
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
}

export function createProfilePublisher(deps: ProfilePublisherDeps): ProfilePublisher {
  let endPass: (() => void) | null = null;

  function startPass(): void {
    let covered: string | null = null;
    let settled: string | null = null;
    let latest: ProfileInputs | null = null;
    let writing = false;
    let ended = false;
    let timer = deps.setTimer(() => finish(), CONFIRM_TIMEOUT_MS);

    const look = (): void => {
      // /me opened mid-pass: it is the one writer now, and the mark stays
      // for the pass that follows its release.
      if (deps.held()) {
        end();
        return;
      }
      if (latest === null || !latest.confirmed) return;
      const { books, sessions, authors, zones, profile } = latest;
      if (
        books === undefined || sessions === undefined || authors === undefined
        || zones === undefined || profile === undefined
      ) return;
      // This look reads everything written up to the mark now in place.
      covered = deps.mark();
      // A write in flight runs on its own deadline, and looks again when
      // it lands.
      if (writing) return;
      deps.clearTimer(timer);
      timer = deps.setTimer(() => finish(), SETTLE_MS);
      if (profile === null) return;
      const payload = libraryProfilePayload(books, sessions, authors, zones, deps.now());
      const step = profileSyncStep(profile, payload, settled);
      settled = step.settled;
      if (!step.write) return;
      const key = profilePayloadKey(payload);
      writing = true;
      deps.clearTimer(timer);
      timer = deps.setTimer(() => finish(), CONFIRM_TIMEOUT_MS);
      deps.publish(profile.username, payload).then(
        () => {
          writing = false;
          settled = key;
          // The library may have moved while the write was in flight.
          if (!ended) look();
        },
        // Reported where it was written (Database.updateProfile). The pass
        // ends without retrying, and the mark stays for the next attempt.
        () => {
          writing = false;
          end();
        },
      );
    };

    const stops: Array<() => void> = [];
    function end(): void {
      if (ended) return;
      ended = true;
      deps.clearTimer(timer);
      for (const stop of stops) stop();
      endPass = null;
    }
    endPass = end;
    // A store delivers its current value during subscribe, which can end
    // the pass before the subscription's stop is in hand.
    const hold = (stop: () => void): void => {
      if (ended) stop();
      else stops.push(stop);
    };

    let watchingLibrary = false;
    hold(deps.watchProfile((profile, confirmed) => {
      if (ended || watchingLibrary || !confirmed || profile === undefined) return;
      if (deps.held()) {
        end();
        return;
      }
      if (profile === null) {
        // Nothing is published for this reader, so the library is not
        // loaded and the mark has nothing to wait for.
        const mark = deps.mark();
        end();
        if (mark !== null) deps.clear(mark);
        return;
      }
      watchingLibrary = true;
      hold(deps.watch((inputs) => {
        if (ended) return;
        latest = inputs;
        look();
      }));
    }));

    function finish(): void {
      if (ended) return;
      end();
      // No look yet, or a write the server has not taken: the mark stays.
      if (covered === null || writing) return;
      deps.clear(covered);
      // A mark left after the last look is a change this pass did not read.
      request();
    }
  }

  function request(): void {
    if (endPass !== null || deps.held() || deps.mark() === null) return;
    startPass();
  }

  return {
    request,
    stop: () => endPass?.(),
  };
}
