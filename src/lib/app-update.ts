import { updated } from '$app/state';

// Shared with src/service-worker.ts (which may not import $lib code);
// tests/pwa.test.ts pins the two literals together.
const SKIP_WAITING = 'book-tracker:skip-waiting';
// Activation is deleting old caches and claiming clients: milliseconds. The
// bound only keeps a worker that went redundant mid-handoff from holding the
// navigation forever.
const ACTIVATION_TIMEOUT_MS = 3000;

// The active registration, held so a navigation can ask synchronously
// whether a new worker is waiting (beforeNavigate can only cancel in the
// same tick). `waiting` is a live attribute: it fills in when an install
// finishes, without a new lookup.
let registration: ServiceWorkerRegistration | undefined;

// An installed app kept in memory never reloads by itself, and the service
// worker answers every app navigation from its own cached release. Each
// return to the foreground therefore asks both questions again: is there a
// newer release (version.json, never precached), and is there a newer
// worker to install it (the worker script, fetched by the browser).
export function checkForUpdatesOnResume(): () => void {
  void navigator.serviceWorker?.ready.then((ready) => {
    registration = ready;
  });
  const onVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    void updated.check();
    void navigator.serviceWorker?.getRegistration().then((current) =>
      current?.update().catch((error: unknown) => {
        // Offline or a failing worker script: the next resume asks again.
        console.warn('Service worker update check failed', error);
      })
    );
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => document.removeEventListener('visibilitychange', onVisibilityChange);
}

// Once a newer release exists, the next tap on a link to another page becomes
// a full page load instead, so the switch never happens under an open dialog
// or a half-typed form. Only link taps qualify: goto() (admin search rewrites
// its URL per keystroke), back/forward (cancelling a popstate rewinds history
// and the reload would leave a duplicate entry) and same-page query changes
// stay client-side.
//
// The full load is only worth it when it lands on the new release. Under a
// controlling worker that means a new worker has finished installing and is
// waiting for this page to go away: it is told to take over first, so the
// load is answered with the new shell. While it is still installing (or its
// install failed) the current worker would answer with this same release, so
// the navigation stays client-side and a later tap tries again. A page no
// worker controls loads from the network, which already serves the new
// release.
export function loadNewReleaseOnNavigate(navigation: {
  type: string;
  from: { url: URL } | null;
  to: { url: URL } | null;
  willUnload: boolean;
  cancel(): void;
}): void {
  if (!updated.current || navigation.willUnload || navigation.to === null) return;
  if (navigation.type !== 'link' || navigation.to.url.pathname === navigation.from?.url.pathname) return;
  const container = navigator.serviceWorker;
  const waiting = registration?.waiting ?? null;
  if (container?.controller && waiting === null) return;
  const target = navigation.to.url.href;
  navigation.cancel();
  void (waiting === null || container === undefined
    ? Promise.resolve()
    : activate(container, waiting)
  ).then(() => {
    location.href = target;
  });
}

async function activate(container: ServiceWorkerContainer, waiting: ServiceWorker): Promise<void> {
  const controllerChanged = new Promise<void>((resolve) => {
    container.addEventListener('controllerchange', () => resolve(), { once: true });
  });
  waiting.postMessage(SKIP_WAITING);
  await Promise.race([
    controllerChanged,
    new Promise<void>((resolve) => setTimeout(resolve, ACTIVATION_TIMEOUT_MS)),
  ]);
}
