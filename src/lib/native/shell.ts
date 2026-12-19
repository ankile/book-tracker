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

// Sent once per page load so the pre-Auth launch preflight and the signed-in
// bridge share the same `hello` round-trip.
let helloReply: Promise<unknown> | undefined;
export function sendHelloOnce(shell: ShellHandler): Promise<unknown> {
  helloReply ??= post(shell, { type: 'hello' });
  return helloReply;
}
