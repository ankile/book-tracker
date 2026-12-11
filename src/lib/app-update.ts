import { updated } from '$app/state';

// Shared with src/service-worker.ts (which may not import $lib code);
// tests/pwa.test.ts pins the two literals together.
const SKIP_WAITING = 'book-tracker:skip-waiting';
// Activation is deleting old caches and claiming clients: milliseconds. The
// bound only keeps a worker that went redundant mid-handoff from holding the
// navigation forever.
const ACTIVATION_TIMEOUT_MS = 3000;

// An installed app kept in memory never reloads by itself, and the service
// worker answers every app navigation from its own cached release. Each
// return to the foreground therefore asks both questions again: is there a
// newer release (version.json, never precached), and is there a newer
// worker to install it (the worker script, fetched by the browser).
export function checkForUpdatesOnResume(): () => void {
  const onVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    void updated.check();
    void navigator.serviceWorker?.getRegistration().then((registration) =>
      registration?.update().catch((error: unknown) => {
        // Offline or a failing worker script: the next resume asks again.
        console.warn('Service worker update check failed', error);
      })
    );
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => document.removeEventListener('visibilitychange', onVisibilityChange);
}

// Once a newer release exists, the next client-side navigation becomes a full
// page load instead, so the switch never happens under an open dialog or a
// half-typed form. A worker that finished installing the new release is
// waiting for this page to go away; it is told to take over first, so the
// full load is answered with the new shell rather than this worker's old one.
export function loadNewReleaseOnNavigate(
  navigation: { to: { url: URL } | null; willUnload: boolean; cancel(): void },
): void {
  if (!updated.current || navigation.willUnload || navigation.to === null) return;
  const target = navigation.to.url.href;
  navigation.cancel();
  void activateWaitingWorker().then(() => {
    location.href = target;
  });
}

async function activateWaitingWorker(): Promise<void> {
  const container = navigator.serviceWorker;
  if (container === undefined) return;
  const waiting = (await container.getRegistration())?.waiting;
  if (!waiting) return;
  const controllerChanged = new Promise<void>((resolve) => {
    container.addEventListener('controllerchange', () => resolve(), { once: true });
  });
  waiting.postMessage(SKIP_WAITING);
  await Promise.race([
    controllerChanged,
    new Promise<void>((resolve) => setTimeout(resolve, ACTIVATION_TIMEOUT_MS)),
  ]);
}
