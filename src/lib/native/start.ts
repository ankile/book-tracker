// Entry point for the iPhone shell bridge. Outside the shell this does
// nothing: no bridge code loads and no listener is added.
import { holdLaunchRelease } from '../app-update.ts';
import { addError } from '../stores/errors.ts';
import { nativeShell, sendHelloOnce } from './shell.ts';

// Starts `hello` immediately inside the iPhone shell (before Firebase Auth
// finishes restoring) so a lock-screen Stop holds any waiting Service Worker
// reload before `loadNewReleaseAtLaunch()` can fire.
export function prefetchNativeHello(): void {
  const shell = nativeShell();
  if (shell === null) return;
  void sendHelloOnce(shell)
    .then((reply) => {
      if (reply !== null && typeof reply === 'object' && 'pendingStop' in reply && reply.pendingStop !== null) {
        holdLaunchRelease();
      }
    })
    .catch((error: unknown) => {
      addError(`The iPhone app bridge failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}

// uid is the signed-in, verified account, or null once signed out.
export function startNativeShell(uid: string | null): () => void {
  const shell = nativeShell();
  if (shell === null) return () => {};
  let cancelled = false;
  let stop: (() => void) | undefined;
  void import('./bridge.ts').then(({ signedOut, startBridge }) => {
    if (cancelled) return;
    if (uid === null) signedOut(shell);
    else stop = startBridge(shell, uid);
  }).catch(() => addError('The iPhone app bridge could not load. Reload to retry.'));
  return () => {
    cancelled = true;
    stop?.();
  };
}
