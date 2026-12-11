// Entry point for the iPhone shell bridge. Outside the shell this does
// nothing: no bridge code loads and no listener is added.
import { addError } from '../stores/errors.ts';
import { nativeShell } from './shell.ts';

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
