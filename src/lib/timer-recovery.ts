import { FirebaseError } from "firebase/app";
import { auth } from "./firebase/auth.ts";
import { Database } from "./firebase/db.ts";
import type { UserDocument } from "./firebase/decoders.ts";
import {
  isTimerV2,
  reconcileTimerOutbox,
  surfaceRefusedStarts,
} from "./firebase/timeTracking.ts";
import { listOutbox } from "./firebase/timerOutbox.ts";
import type { Book } from "./interfaces/book.ts";
import { addError } from "./stores/errors.ts";
import { effectiveConnection } from "../../shared/timeTracking.ts";

// Whether a recovery pass has anything to do. Saved operations on this
// device need replaying. A time tracking connection can have server queue
// rows this browser never saved (accepted on another device, or awaiting a
// retry window), which only the sweep picks up. A version 2 timer is
// lifecycle state worth a pass. With none of these there is nothing to
// recover: a connection change requires every queue row to be resolved
// (assertConnectionIdle), and an unconnected reader's timers create none.
export function recoveryNeeded(
  saved: number,
  user: object | null,
  books: readonly Pick<Book, "activeTimer">[],
): boolean {
  return (
    saved > 0 ||
    (user !== null && effectiveConnection(user).provider !== "none") ||
    books.some((book) => isTimerV2(book.activeTimer))
  );
}

// Minimum interval between idle sweeps when no local outbox rows or active
// v2 timers exist. Persisted in sessionStorage per uid so hard navigations
// and reloads within the window do not re-sweep an empty queue or pull in
// firebase/functions on non-timer routes; first launch in a session,
// reconnects, and the 5-minute interval still sweep immediately.
export const SWEEP_MIN_INTERVAL_MS = 300_000;
const SWEEP_STORAGE_PREFIX = "book-tracker:timer-sweep:";

function readLastSweepAt(uid: string): number {
  if (typeof sessionStorage === "undefined") return 0;
  const raw = sessionStorage.getItem(`${SWEEP_STORAGE_PREFIX}${uid}`);
  if (raw === null) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= Date.now() ? parsed : 0;
}

function writeLastSweepAt(uid: string, at: number): void {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.setItem(`${SWEEP_STORAGE_PREFIX}${uid}`, String(at));
}

export function startTimerRecovery(uid: string): () => void {
  let stopped = false;
  let running = false;
  let lastSweepAt = readLastSweepAt(uid);
  let user: UserDocument | null | undefined;
  let books: Book[] | undefined;
  const recover = async (forceSweep = false) => {
    if (
      stopped ||
      running ||
      !navigator.onLine ||
      document.visibilityState !== "visible" ||
      auth.currentUser?.uid !== uid
    )
      return;
    running = true;
    try {
      // Saved operations replay whatever the listeners do. Only the
      // nothing-saved shortcut needs the profile and books, so it waits for
      // their first snapshot, which starts the pass again.
      const saved = (await listOutbox(uid)).length;
      if (
        saved === 0 &&
        (user === undefined ||
          books === undefined ||
          !recoveryNeeded(0, user, books))
      )
        return;
      await reconcileTimerOutbox(uid);
      const hasActiveV2 = books?.some((book) => isTimerV2(book.activeTimer)) ?? false;
      const sweepDue =
        forceSweep ||
        saved > 0 ||
        hasActiveV2 ||
        lastSweepAt === 0 ||
        Date.now() - lastSweepAt >= SWEEP_MIN_INTERVAL_MS;
      if (sweepDue && !stopped && navigator.onLine && auth.currentUser?.uid === uid) {
        // The sweep runs on the server whether or not this client waits for
        // it; at its deadline the next pass picks up whatever is left.
        const { timerSweep } = await import("./firebase/functions.ts");
        let swept = true;
        await timerSweep({}).catch((error: unknown) => {
          if (
            !(error instanceof FirebaseError) ||
            error.code !== "functions/deadline-exceeded"
          )
            throw error;
          swept = false;
        });
        if (swept) {
          lastSweepAt = Date.now();
          writeLastSweepAt(uid, lastSweepAt);
        }
      }
      if (!stopped && navigator.onLine && auth.currentUser?.uid === uid) {
        await surfaceRefusedStarts(uid);
      }
    } catch {
      if (!stopped && auth.currentUser?.uid === uid) {
        addError(
          "Timer recovery could not finish. It will retry when connected; saved operations remain in Time tracking settings.",
        );
      }
    } finally {
      running = false;
    }
  };
  // Saved timer operations should not wait for the five-minute tick when
  // the app returns to the foreground (an iOS home-screen app resumes
  // without reloading).
  const foreground = () => {
    if (document.visibilityState === "visible") void recover(false);
  };
  const online = () => {
    void recover(true);
  };
  const periodic = () => {
    void recover(true);
  };
  const stopUser = Database.getUser(uid).subscribe((value) => {
    const first = user === undefined && value !== undefined;
    user = value;
    if (first) void recover(false);
  });
  const stopBooks = Database.getAllBooks(uid).subscribe((value) => {
    const first = books === undefined && value !== undefined;
    books = value;
    if (first) void recover(false);
  });
  void recover(false);
  window.addEventListener("online", online);
  document.addEventListener("visibilitychange", foreground);
  const interval = window.setInterval(periodic, SWEEP_MIN_INTERVAL_MS);
  return () => {
    stopped = true;
    stopUser();
    stopBooks();
    window.removeEventListener("online", online);
    document.removeEventListener("visibilitychange", foreground);
    window.clearInterval(interval);
  };
}
