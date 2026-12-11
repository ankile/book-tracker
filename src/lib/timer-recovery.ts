import { FirebaseError } from "firebase/app";
import { auth } from "./firebase/auth.ts";
import { Database } from "./firebase/db.ts";
import type { UserDocument } from "./firebase/decoders.ts";
import { timerSweep } from "./firebase/functions.ts";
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

export function startTimerRecovery(uid: string): () => void {
  let stopped = false;
  let running = false;
  let user: UserDocument | null | undefined;
  let books: Book[] | undefined;
  const recover = async () => {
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
      if (!stopped && navigator.onLine && auth.currentUser?.uid === uid) {
        // The sweep runs on the server whether or not this client waits for
        // it; at its deadline the next pass picks up whatever is left.
        await timerSweep({}).catch((error: unknown) => {
          if (
            !(error instanceof FirebaseError) ||
            error.code !== "functions/deadline-exceeded"
          )
            throw error;
        });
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
    if (document.visibilityState === "visible") void recover();
  };
  const stopUser = Database.getUser(uid).subscribe((value) => {
    const first = user === undefined && value !== undefined;
    user = value;
    if (first) void recover();
  });
  const stopBooks = Database.getAllBooks(uid).subscribe((value) => {
    const first = books === undefined && value !== undefined;
    books = value;
    if (first) void recover();
  });
  void recover();
  window.addEventListener("online", recover);
  document.addEventListener("visibilitychange", foreground);
  const interval = window.setInterval(recover, 300_000);
  return () => {
    stopped = true;
    stopUser();
    stopBooks();
    window.removeEventListener("online", recover);
    document.removeEventListener("visibilitychange", foreground);
    window.clearInterval(interval);
  };
}
