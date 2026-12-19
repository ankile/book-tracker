// Mirrors the signed-in account's timer to the iPhone shell, which shows it
// as a Live Activity (docs/ios-live-activity.md). Loaded only inside the shell.
import { doc, onSnapshot } from 'firebase/firestore';
import type { Unsubscribe } from 'firebase/firestore';
import { db } from '../firebase/db.ts';
import { decodeBook } from '../firebase/decoders.ts';
import { registerLiveActivityDevice } from '../firebase/functions.ts';
import { startOnThisDevice } from '../firebase/timerClock.ts';
import { addError } from '../stores/errors.ts';
import type { Book } from '../interfaces/book.ts';
import { confirmedSnapshot, decodeHelloReply, decodeShellEvent, decodeTimerReply, shownTimer, timerPayload } from './protocol.ts';
import type { HelloReply, ShellMessage, ShownTimer } from './protocol.ts';
import { clearShellEvents, post, sendHelloOnce, subscribeShellEvents } from './shell.ts';
import type { ShellHandler } from './shell.ts';
import { claimShows, clearStopRequest, requestStop } from './stopRequests.ts';

function failed(error: unknown): void {
  addError(`The iPhone app bridge failed: ${error instanceof Error ? error.message : String(error)}`);
}

function send(shell: ShellHandler, message: ShellMessage): void {
  void post(shell, message).catch(failed);
}

// Once per page load. Its pending stop is filed once, unless sign-out cleared it.
let hello: Promise<HelloReply> | undefined;
let helloPendingStopCleared = false;
function helloOnce(shell: ShellHandler): Promise<HelloReply> {
  if (hello === undefined) {
    const request = sendHelloOnce(shell).then((reply) => {
      const decoded = decodeHelloReply(reply);
      if (!helloPendingStopCleared && decoded.pendingStop !== null) {
        requestStop(decoded.pendingStop);
      }
      return decoded;
    }).catch((error: unknown) => {
      if (hello === request) hello = undefined;
      throw error;
    });
    hello = request;
  }
  return hello;
}

export function signedOut(shell: ShellHandler): void {
  helloPendingStopCleared = true;
  clearShellEvents();
  clearStopRequest();
  send(shell, { type: 'signedOut' });
}

export function startBridge(shell: ShellHandler, uid: string): () => void {
  let stopped = false;

  // Registers the shell to this account unless it already is. The shell
  // says who it is registered to in the hello reply and in every timer
  // reply, so a registration the backend refused is replaced without a reload.
  let registering = false;
  const ensureRegistered = async (registeredUid: string | null) => {
    if (stopped || registering || registeredUid === uid) return;
    registering = true;
    try {
      const { deviceId } = await helloOnce(shell);
      const { secret } = (await registerLiveActivityDevice({ deviceId })).data;
      if (!stopped) await post(shell, { type: 'register', uid, secret });
    } catch (error) {
      // Allow the next timer snapshot to retry registration if it failed while
      // an earlier timer publish was suppressed or already marked published.
      lastPublishedPayload = undefined;
      throw error;
    } finally {
      registering = false;
    }
  };
  const onEvent = (event: Event) => {
    try {
      if (!(event instanceof CustomEvent)) throw new TypeError('booktracker-native must be a CustomEvent.');
      requestStop(decodeShellEvent(event.detail));
    } catch (error) {
      failed(error);
    }
  };
  // Subscribe after the initial `helloOnce` attempt settles so a resolved
  // `hello`'s `pendingStop` is filed before newer buffered stops drain, while
  // a failed handshake still attaches the listener for later stops.
  let stopEvents: (() => void) | undefined;
  const subscribeEvents = () => {
    if (stopped || stopEvents !== undefined) return;
    stopEvents = subscribeShellEvents(onEvent);
  };
  void helloOnce(shell)
    .then(({ registeredUid }) => {
      if (stopped) return;
      subscribeEvents();
      return ensureRegistered(registeredUid);
    })
    .catch((error: unknown) => {
      failed(error);
      subscribeEvents();
    });

  // undefined until a confirmed snapshot arrives; book is null when it is
  // missing. A claim served from the cache alone is not acted on: it may
  // say "no timer" from before one started on another device, and the shell
  // would end that timer's activity. Metadata changes are listened to so
  // the server confirming an unchanged cached document is seen.
  let shown: ShownTimer | null | undefined;
  let book: Book | null | undefined;
  let watchedBookId: string | null = null;
  let stopBook: Unsubscribe | undefined;
  let stopClaim: Unsubscribe | undefined;
  let lastPublishedPayload: string | undefined;
  const publish = () => {
    if (shown === undefined || (shown !== null && book === undefined)) return;
    const payload = timerPayload(shown, book ?? null, startOnThisDevice);
    const key = JSON.stringify(payload);
    if (key === lastPublishedPayload) return;
    lastPublishedPayload = key;
    void post(shell, { type: 'timer', uid, timer: payload })
      .then((reply) => {
        const { registeredUid } = decodeTimerReply(reply);
        if (registeredUid !== uid && lastPublishedPayload === key) {
          lastPublishedPayload = undefined;
        }
        return ensureRegistered(registeredUid);
      })
      .catch((error: unknown) => {
        if (lastPublishedPayload === key) lastPublishedPayload = undefined;
        failed(error);
      });
  };
  const watch = () => {
    stopClaim = onSnapshot(doc(db, 'users', uid, 'timerLifecycle', 'current'), { includeMetadataChanges: true }, (snap) => {
      if (!confirmedSnapshot(snap.metadata)) return;
      shown = shownTimer(snap.exists() ? snap.data() : undefined);
      claimShows(shown?.timerId ?? null);
      const bookId = shown?.bookId ?? null;
      if (bookId !== watchedBookId) {
        stopBook?.();
        stopBook = undefined;
        book = undefined;
        watchedBookId = bookId;
        if (bookId !== null) {
          stopBook = onSnapshot(doc(db, 'users', uid, 'books', bookId), { includeMetadataChanges: true }, (bookSnap) => {
            // A cached book is good enough to show; a book missing from the
            // cache alone is not known to be missing.
            if (bookSnap.exists()) book = decodeBook(bookSnap.id, bookSnap.data(), bookSnap.ref.path);
            else if (confirmedSnapshot(bookSnap.metadata)) book = null;
            else return;
            publish();
          }, failed);
        }
      }
      publish();
    }, failed);
  };
  const unwatch = () => {
    stopClaim?.();
    stopClaim = undefined;
    stopBook?.();
    stopBook = undefined;
    shown = undefined;
    book = undefined;
    watchedBookId = null;
    lastPublishedPayload = undefined;
    claimShows(undefined);
  };

  // Only a visible page knows the claim. In the background the page is
  // suspended and hears nothing, so what the server confirmed before says
  // nothing about now: a timer may have started or stopped elsewhere. The
  // claim is dropped when the page hides and listened to anew when it shows;
  // a listener added anew is confirmed only by an answer the server gives
  // after that. This holds while nothing else listens to the claim document:
  // a second listener would hand its view, already confirmed, to this one.
  const onVisibility = () => {
    if (document.visibilityState !== 'visible') unwatch();
    else if (stopClaim === undefined) watch();
  };
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();

  return () => {
    stopped = true;
    stopEvents?.();
    document.removeEventListener('visibilitychange', onVisibility);
    unwatch();
  };
}
