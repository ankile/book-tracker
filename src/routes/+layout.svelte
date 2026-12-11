<script lang="ts">
  import 'bootstrap/dist/css/bootstrap.min.css';
  import { page } from '$app/state';
  import { user } from '$lib/firebase/auth.ts';
  import Navbar from '$lib/components/Navbar.svelte';
  import Footer from '$lib/components/Footer.svelte';
  import EmailVerificationBanner from '$lib/components/EmailVerificationBanner.svelte';
  import Login from '$lib/components/Login.svelte';
  import LaunchScreen from '$lib/components/LaunchScreen.svelte';
  import ErrorBanner from '$lib/components/ErrorBanner.svelte';
  import { addError } from '$lib/stores/errors.ts';
  import { startNativeShell } from '$lib/native/start.ts';
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();

  // /profiles/<username> is the shareable public page: no auth gate and no
  // launch screen (the page doesn't need the session, so there is nothing
  // to wait for). It gets a minimal header instead of the app navbar —
  // just a "Go to app" link to /, which the gate below resolves to the
  // login screen when signed out and Reading when signed in.
  const publicRoute = $derived(page.route.id?.startsWith('/profiles') ?? false);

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
    if (!userId || !emailVerified || publicRoute) return;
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

  // The iPhone app's Live Activity bridge (docs/ios-live-activity.md);
  // inert outside the app.
  $effect(() => {
    if (nativeUid === undefined || publicRoute) return;
    return startNativeShell(nativeUid);
  });

  // Paint the requested page before loading route code and shared app data.
  // History and catalog listeners are owned by their consuming pages.
  $effect(() => {
    if (!userId || publicRoute) return;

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
      const timeoutId = window.setTimeout(start, 0);
      cancelStart = () => window.clearTimeout(timeoutId);
    }

    return () => {
      cancelled = true;
      cancelStart();
      stopPrefetch?.();
    };
  });
</script>

<style>
  :global(body) {
    margin: 0;
    padding: 0;
  }

  main {
    flex: 1;
    text-align: center;
    padding: 0;
    margin: 0 auto;
    width: 100%;
  }

  .public-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.6rem 1rem;
    background: #212529;
    color: white;
  }

  .public-bar .brand {
    font-weight: 600;
  }

  .public-bar .go-to-app {
    color: white;
    text-decoration: none;
    font-weight: 600;
    padding: 0.35rem 1rem;
    border: 1px solid rgba(255, 255, 255, 0.5);
    border-radius: 5px;
  }

  .public-bar .go-to-app:hover {
    background: rgba(255, 255, 255, 0.1);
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

<ErrorBanner />

{#if publicRoute}
  <div class="app-view">
    <header class="public-bar">
      <span class="brand">Book Tracker</span>
      <a class="go-to-app" href="/" data-sveltekit-reload>Go to app</a>
    </header>
    <main>
      {@render children()}
    </main>
    <Footer publicView />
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
