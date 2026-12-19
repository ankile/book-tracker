// The iPhone shell's script message handler, present only inside the
// app's WKWebView (docs/ios-live-activity.md). Its replies are promises.
import type { ShellMessage } from './protocol.ts';

export interface ShellHandler {
  postMessage(message: unknown): Promise<unknown>;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: { bookTracker?: ShellHandler } };
  }
}

export function nativeShell(): ShellHandler | null {
  return window.webkit?.messageHandlers?.bookTracker ?? null;
}

export function post(shell: ShellHandler, message: ShellMessage): Promise<unknown> {
  return shell.postMessage({ v: 1, ...message });
}

// Buffer `booktracker-native` events from the moment `hello` is sent (when the
// Swift shell marks the page as listening) until `bridge.ts` mounts after Auth
// restores, so a lock-screen Stop tapped during Auth restoration is never lost.
let bufferInstalled = false;
let onBufferedEvent: (() => void) | undefined;
let activeEventListener: ((event: Event) => void) | undefined;
const bufferedEvents: Event[] = [];

function ensureShellEventBuffer(): void {
  if (bufferInstalled || typeof window === 'undefined') return;
  bufferInstalled = true;
  window.addEventListener('booktracker-native', (event: Event) => {
    onBufferedEvent?.();
    if (activeEventListener !== undefined) {
      activeEventListener(event);
    } else {
      bufferedEvents.push(event);
    }
  });
}

export function subscribeShellEvents(listener: (event: Event) => void): () => void {
  ensureShellEventBuffer();
  activeEventListener = listener;
  while (bufferedEvents.length > 0) {
    const next = bufferedEvents.shift();
    if (next !== undefined) listener(next);
  }
  return () => {
    if (activeEventListener === listener) activeEventListener = undefined;
  };
}

export function clearShellEvents(): void {
  bufferedEvents.length = 0;
}

// Sent once per page load so the pre-Auth launch preflight and the signed-in
// bridge share the same `hello` round-trip. A rejected `hello` is not cached.
let helloReply: Promise<unknown> | undefined;
export function sendHelloOnce(shell: ShellHandler): Promise<unknown> {
  ensureShellEventBuffer();
  if (helloReply === undefined) {
    const request = post(shell, { type: 'hello' }).catch((error: unknown) => {
      if (helloReply === request) helloReply = undefined;
      throw error;
    });
    helloReply = request;
  }
  return helloReply;
}

// Starts `hello` immediately inside the iPhone shell (before Auth restores) so
// any pending or mid-launch lock-screen Stop holds Service Worker reloads.
export function prefetchNativeHello(
  onPendingStop: () => void,
  onError: (error: unknown) => void,
): void {
  const shell = nativeShell();
  if (shell === null) return;
  onBufferedEvent = onPendingStop;
  void sendHelloOnce(shell)
    .then((reply) => {
      if (reply !== null && typeof reply === 'object' && 'pendingStop' in reply && reply.pendingStop !== null) {
        onPendingStop();
      }
    })
    .catch(onError);
}
