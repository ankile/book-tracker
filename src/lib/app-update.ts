import { updated } from '$app/state';

// Shared with src/service-worker.ts (which may not import $lib code);
// tests/pwa.test.ts pins the two literals together.
const SKIP_WAITING = 'book-tracker:skip-waiting';
// Activation is deleting old caches and claiming clients: milliseconds. The
// bound only keeps a worker that went redundant mid-handoff from holding the
// navigation forever.
const ACTIVATION_TIMEOUT_MS = 3000;

// A launch's new release may take over this long after the page mounts,
// if the reader has not touched the page by then.
export const LAUNCH_TAKEOVER_MS = 15_000;
// Set in sessionStorage once a launch has handed over, so a reload that
// lands on the same release again cannot hand over (and reload) again.
const LAUNCH_TAKEOVER_KEY = 'book-tracker:launch-takeover';
// Work the page started for the reader without a tap on it holds the
// launch handover (holdLaunchRelease).
let launchHeld = false;
let stopLaunchHandover = () => {};

// The active registration, held so a navigation can ask synchronously
// whether a new worker is waiting (beforeNavigate can only cancel in the
// same tick). `waiting` is a live attribute: it fills in when an install
// finishes, without a new lookup.
let registration: ServiceWorkerRegistration | undefined;
// Set once a new worker has replaced the one that controlled this page:
// another tab (or a launch handover the page held) handed over to a new
// release, and this page still runs the old one. Nothing is left waiting,
// yet a full load lands on the new release. A first install's worker
// claiming a page nothing controlled is the page's own release, not a new one.
let controllerReplaced = false;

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
  let controlled = Boolean(navigator.serviceWorker?.controller);
  const onControllerChange = () => {
    if (controlled) controllerReplaced = true;
    controlled = true;
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
  };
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
// release, and so does a page whose controller another tab already replaced.
export function loadNewReleaseOnNavigate(navigation: {
  type: string;
  from: { url: URL } | null;
  to: { url: URL } | null;
  willUnload: boolean;
  cancel(): void;
}): void {
  // A replaced controller is itself a newer release, before any version check says so.
  if (!(updated.current || controllerReplaced) || navigation.willUnload || navigation.to === null) return;
  if (navigation.type !== 'link' || navigation.to.url.pathname === navigation.from?.url.pathname) return;
  const container = navigator.serviceWorker;
  const waiting = registration?.waiting ?? null;
  if (container?.controller && waiting === null && !controllerReplaced) return;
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

// A cold launch of the installed app paints from its worker's cached
// release at once, while the browser fetches the worker script behind it
// and installs a newer release if there is one. If that install finishes
// (or had already finished) before the reader touches the page, the new
// worker takes over and the page reloads into the new release: nothing has
// been typed or opened yet, so nothing is lost. After a tap or a key, or
// once LAUNCH_TAKEOVER_MS has passed, the new release waits for the next
// link tap instead (loadNewReleaseOnNavigate). A hidden page is left
// alone, and a session hands over at launch at most once.
export function loadNewReleaseAtLaunch(): () => void {
  const container = navigator.serviceWorker;
  if (launchHeld || !container?.controller || sessionStorage.getItem(LAUNCH_TAKEOVER_KEY) !== null) return () => {};
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('pointerdown', stop, true);
    document.removeEventListener('keydown', stop, true);
  };
  stopLaunchHandover = stop;
  const timer = setTimeout(stop, LAUNCH_TAKEOVER_MS);
  document.addEventListener('pointerdown', stop, true);
  document.addEventListener('keydown', stop, true);
  void container.ready.then((ready) => {
    const takeOver = () => {
      const waiting = ready.waiting;
      if (stopped || waiting === null || document.visibilityState !== 'visible') return;
      stop();
      sessionStorage.setItem(LAUNCH_TAKEOVER_KEY, String(Date.now()));
      // A hold that lands while the new worker takes over keeps this page:
      // it is then the old release under the new worker, and the next link
      // tap loads the new one (controllerReplaced).
      void activate(container, waiting).then(() => {
        if (!launchHeld) location.reload();
      });
    };
    // The browser sets `waiting` before it reports the install finished;
    // until then (or if the install fails) takeOver finds nothing waiting.
    const watch = (worker: ServiceWorker | null) => worker?.addEventListener('statechange', takeOver);
    takeOver();
    watch(ready.installing);
    ready.addEventListener('updatefound', () => watch(ready.installing));
  });
  return stop;
}

// The page is doing something for the reader that no tap on it started: a
// Stop tapped on the iPhone lock screen opens the Reading list's stop flow
// and its Add Reading form (src/lib/native/stopRequests.ts). A launch
// handover would reload that away, so it is called off for this page.
export function holdLaunchRelease(): void {
  launchHeld = true;
  stopLaunchHandover();
}
