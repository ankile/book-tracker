<script lang="ts">
  import { onMount } from 'svelte';
  import { user, hasPersistedSession } from '$lib/firebase/auth.ts';
  import { ensureAppCheck } from '$lib/firebase/index.ts';
  import Navbar from '$lib/components/Navbar.svelte';
  import Footer from '$lib/components/Footer.svelte';
  import EmailVerificationBanner from '$lib/components/EmailVerificationBanner.svelte';
  import Login from '$lib/components/Login.svelte';
  import LaunchScreen from '$lib/components/LaunchScreen.svelte';
  import { addError } from '$lib/stores/errors.ts';
  import { startNativeShell } from '$lib/native/start.ts';
  import { markLaunch, recordStoragePersisted } from '$lib/launch-timing.ts';
  import type { Snippet } from 'svelte';

  // The signed-in app around every route except /profiles/**. The root
  // layout loads this component (and with it Auth and App Check) only for
  // those routes, so an anonymous profile visitor downloads neither.
  let { children }: { children: Snippet } = $props();

  // Decided once, before Auth reports: a device with a persisted session gets
  // the app layout straight away while Auth restores it over the network;
  // one without gets the splash (Auth answers from local state there).
  const resumingSession = hasPersistedSession();
  if (resumingSession) ensureAppCheck();
  markLaunch('shell', { resuming: resumingSession });
  onMount(() => {
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/service-worker.js', {
        type: import.meta.env.DEV ? 'module' : 'classic',
      }).catch((error: unknown) => console.error('Service worker registration failed', error));
    }
  });
  // Firestore loads alongside Auth's restore rather than after it, and the
  // launch probe is attached before the first books snapshot can arrive.
  let launchProbe = resumingSession ? import('$lib/firebase/launchProbe.ts') : undefined;

  // Auth may publish a refreshed user object without changing accounts.
  // Only an actual uid change should restart shared subscriptions.
  const userId = $derived($user?.uid);
  const emailVerified = $derived($user?.emailVerified ?? false);
  // What the iPhone app is told: the verified uid, null once signed out,
  // undefined while there is nothing to tell it yet.
  const nativeUid = $derived(
    $user === undefined || ($user !== null && !emailVerified) ? undefined : ($user?.uid ?? null),
  );

  // Recovery belongs to the signed-in app, including direct Settings loads.
  $effect(() => {
    if (!userId || !emailVerified) return;
    let cancelled = false;
    let stopRecovery: (() => void) | undefined;
    void import('$lib/timer-recovery.ts').then(({ startTimerRecovery }) => {
      if (!cancelled) stopRecovery = startTimerRecovery(userId);
    }).catch(() => {
      if (!cancelled) addError('Timer recovery could not load. Reload to retry.');
    });
    return () => {
      cancelled = true;
      stopRecovery?.();
    };
  });

  // The published profile follows the library from every page
  // (utils/profilePublisher.ts).
  $effect(() => {
    if (!userId || !emailVerified) return;
    let cancelled = false;
    let stopPublishing: (() => void) | undefined;
    void import('$lib/profile-publish.ts').then(({ startProfilePublishing }) => {
      if (!cancelled) stopPublishing = startProfilePublishing(userId);
    }).catch(() => {
      if (!cancelled) addError('Profile publishing could not load. Reload to retry.');
    });
    return () => {
      cancelled = true;
      stopPublishing?.();
    };
  });

  // The iPhone app's Live Activity bridge (docs/ios-live-activity.md);
  // inert outside the app.
  $effect(() => {
    if (nativeUid === undefined) return;
    return startNativeShell(nativeUid);
  });

  // Paint the requested page before loading route code and shared app data.
  // History and catalog listeners are owned by their consuming pages.
  $effect(() => {
    if (!userId) return;

    let cancelled = false;
    let stopPrefetch: (() => void) | undefined;
    const start = async () => {
      const { startAppPrefetch } = await import('$lib/app-prefetch.ts');
      if (cancelled) return;
      stopPrefetch = startAppPrefetch(userId);
    };

    let cancelStart: () => void;
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(start, { timeout: 1500 });
      cancelStart = () => window.cancelIdleCallback(idleId);
    } else {
      // Safari / iOS WKWebView lacks requestIdleCallback; wait until after
      // initial paint instead of competing with first render at t=0.
      let innerFrame: number | undefined;
      let timeoutId: number | undefined;
      const outerFrame = window.requestAnimationFrame(() => {
        innerFrame = window.requestAnimationFrame(() => {
          timeoutId = window.setTimeout(start, 400);
        });
      });
      cancelStart = () => {
        window.cancelAnimationFrame(outerFrame);
        if (innerFrame !== undefined) window.cancelAnimationFrame(innerFrame);
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      };
    }

    return () => {
      cancelled = true;
      cancelStart();
      stopPrefetch?.();
    };
  });

  // Launch and resume timings (src/lib/launch-timing.ts).
  $effect(() => {
    if (!userId) return;
    let cancelled = false;
    let stopProbe: (() => void) | undefined;
    launchProbe ??= import('$lib/firebase/launchProbe.ts');
    launchProbe.then(({ startLaunchProbe }) => {
      if (!cancelled) stopProbe = startLaunchProbe(userId);
    }).catch((error: unknown) => console.error('Launch diagnostics could not load', error));
    return () => {
      cancelled = true;
      stopProbe?.();
    };
  });

  // Firestore's pending writes, the timer outbox and the Auth session all
  // live in this origin's storage, which iOS may evict under pressure unless
  // it is marked persistent. Asked once per page load, after sign-in (the
  // browser decides; a home-screen app is normally granted).
  let storageRequested = false;
  $effect(() => {
    if (!userId || storageRequested) return;
    storageRequested = true;
    if (typeof navigator.storage?.persist !== 'function') {
      recordStoragePersisted('unsupported');
      return;
    }
    void navigator.storage.persisted()
      .then((persisted) => persisted || navigator.storage.persist())
      .then(recordStoragePersisted);
  });
</script>

<style>
  main {
    flex: 1;
    text-align: center;
    padding: 0;
    margin: 0 auto;
    width: 100%;
  }

  .app-view {
    display: flex;
    flex-direction: column;
    min-height: calc(
      100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom)
    );
    min-height: calc(
      100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom)
    );
    background: white;
  }
</style>

{#if $user === undefined && resumingSession}
  <div class="app-view">
    <Navbar pending />
    <main>
      <LaunchScreen resuming />
    </main>
  </div>
{:else if $user === undefined}
  <LaunchScreen />
{:else}
  <div class="app-view">
    {#if $user}
      <Navbar />
      <EmailVerificationBanner />
      <main>
        {@render children()}
      </main>
      <Footer />
    {:else}
      <main>
        <Login />
      </main>
      <Footer publicView />
    {/if}
  </div>
{/if}
