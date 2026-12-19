<script lang="ts">
  import '$lib/styles/base.css';
  import '$lib/launch-timing.ts';
  import { onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { beforeNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import Footer from '$lib/components/Footer.svelte';
  import ErrorBanner from '$lib/components/ErrorBanner.svelte';
  import { checkForUpdatesOnResume, holdLaunchRelease, loadNewReleaseAtLaunch, loadNewReleaseOnNavigate } from '$lib/app-update.ts';
  import { addError } from '$lib/stores/errors.ts';
  import { prefetchNativeHello } from '$lib/native/shell.ts';
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();

  // /profiles/<username> is the shareable public page: no auth gate and no
  // launch screen (the page doesn't need the session, so there is nothing
  // to wait for). It gets a minimal header instead of the app navbar —
  // just a "Go to app" link to /, which the gate resolves to the login
  // screen when signed out and Reading when signed in.
  const publicRoute = $derived(page.route.id?.startsWith('/profiles') ?? false);

  // Every other route runs inside AppShell: Auth, App Check, the navbar and
  // the sign-in gate. It is a separate chunk so the public page never loads
  // it; the import starts as soon as a non-public route is shown. Until it
  // resolves nothing is drawn over app.html's launch background, which is
  // the launch screen's own.
  let appShell: Promise<typeof import('$lib/components/AppShell.svelte')> | undefined = $state();
  $effect.pre(() => {
    if (browser && !publicRoute) {
      prefetchNativeHello(holdLaunchRelease, (error) => {
        addError(`The iPhone app bridge failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      appShell ??= import('$lib/components/AppShell.svelte');
    }
  });

  onMount(checkForUpdatesOnResume);
  onMount(loadNewReleaseAtLaunch);
  beforeNavigate(loadNewReleaseOnNavigate);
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

  .load-failed {
    padding: 3rem 1.5rem;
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
{:else if appShell}
  {#await appShell then { default: AppShell }}
    <AppShell>
      {@render children()}
    </AppShell>
  {:catch error}
    <div class="app-view">
      <main>
        <p class="load-failed">The app could not load ({error instanceof Error ? error.message : String(error)}). <a href="/" data-sveltekit-reload>Reload</a></p>
      </main>
    </div>
  {/await}
{/if}
