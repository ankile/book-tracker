// Mirrors the signed-in account's timer to the iPhone shell, which shows it
// as a Live Activity (docs/ios-live-activity.md). Loaded only inside the shell.
import { doc, onSnapshot } from 'firebase/firestore';
import type { Unsubscribe } from 'firebase/firestore';
import { db } from '../firebase/db.ts';
import { decodeBook } from '../firebase/decoders.ts';
import { registerLiveActivityDevice } from '../firebase/functions.ts';
import { addError } from '../stores/errors.ts';
import type { Book } from '../interfaces/book.ts';
import { confirmedSnapshot, decodeHelloReply, decodeShellEvent, decodeTimerReply, shownTimer, timerPayload } from './protocol.ts';
import type { HelloReply, ShellMessage, ShownTimer } from './protocol.ts';
import { post } from './shell.ts';
import type { ShellHandler } from './shell.ts';
import { claimShows, requestStop } from './stopRequests.ts';

function failed(error: unknown): void {
  addError(`The iPhone app bridge failed: ${error instanceof Error ? error.message : String(error)}`);
}

function send(shell: ShellHandler, message: ShellMessage): void {
  void post(shell, message).catch(failed);
}

// Once per page load. Its pending stop is filed once, whoever signs in.
let hello: Promise<HelloReply> | undefined;
function helloOnce(shell: ShellHandler): Promise<HelloReply> {
  hello ??= post(shell, { type: 'hello' }).then((reply) => {
    const decoded = decodeHelloReply(reply);
    if (decoded.pendingStop !== null) requestStop(decoded.pendingStop);
    return decoded;
  });
  return hello;
}

export function signedOut(shell: ShellHandler): void {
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
    } finally {
      registering = false;
    }
  };
  void helloOnce(shell).then(({ registeredUid }) => ensureRegistered(registeredUid)).catch(failed);

  const onEvent = (event: Event) => {
    if (!(event instanceof CustomEvent)) throw new TypeError('booktracker-native must be a CustomEvent.');
    requestStop(decodeShellEvent(event.detail));
  };
  window.addEventListener('booktracker-native', onEvent);

  // undefined until a confirmed snapshot arrives; book is null when it is
  // missing. A claim served from the cache alone is not acted on: it may
  // say "no timer" from before one started on another device, and the shell
  // would end that timer's activity. Metadata changes are listened to so
  // the server confirming an unchanged cached document is seen.
  let shown: ShownTimer | null | undefined;
  let book: Book | null | undefined;
  let watchedBookId: string | null = null;
  let stopBook: Unsubscribe | undefined;
  const publish = () => {
    if (shown === undefined || (shown !== null && book === undefined)) return;
    // Only a visible page speaks for the timer. A snapshot that lands after
    // the app went to the background would leave the shell holding a stale
    // answer while it is suspended; becoming visible publishes again.
    if (document.visibilityState !== 'visible') return;
    void post(shell, { type: 'timer', uid, timer: timerPayload(shown, book ?? null) })
      .then((reply) => ensureRegistered(decodeTimerReply(reply).registeredUid))
      .catch(failed);
  };
  const stopClaim = onSnapshot(doc(db, 'users', uid, 'timerLifecycle', 'current'), { includeMetadataChanges: true }, (snap) => {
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

  const onVisible = () => publish();
  document.addEventListener('visibilitychange', onVisible);

  return () => {
    stopped = true;
    window.removeEventListener('booktracker-native', onEvent);
    document.removeEventListener('visibilitychange', onVisible);
    stopClaim();
    stopBook?.();
    claimShows(undefined);
  };
}
