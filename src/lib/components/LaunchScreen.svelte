<script lang="ts">
  // resuming: this device holds a session Auth is still restoring, so the
  // app layout (drawn around this by AppShell) is shown with placeholders
  // instead of the full-screen splash.
  let { resuming = false }: { resuming?: boolean } = $props();
  const title = 'Book Tracker';
  // Restoring a session waits on Auth's network round trips; on a weak link
  // each can take its full timeout. Past this, say so rather than spin.
  const STILL_CONNECTING_MS = 3000;
  let stillConnecting = $state(false);

  $effect(() => {
    const timer = setTimeout(() => (stillConnecting = true), STILL_CONNECTING_MS);
    return () => clearTimeout(timer);
  });

  const message = $derived(stillConnecting ? 'Still connecting…' : 'Opening your library…');
</script>

{#if resuming}
  <div class="library-skeleton" role="status" aria-live="polite">
    <p class="connecting" class:visually-hidden={!stillConnecting}>{message}</p>
    {#each [0, 1, 2] as row (row)}
      <div class="skeleton-card" aria-hidden="true">
        <span class="skeleton-cover"></span>
        <span class="skeleton-lines">
          <span class="skeleton-line wide"></span>
          <span class="skeleton-line"></span>
        </span>
      </div>
    {/each}
  </div>
{:else}
  <div class="launch-screen" role="status" aria-live="polite">
    <div class="brand">
      <div class="book" aria-hidden="true">
        <span class="page left-page"></span>
        <span class="page right-page"></span>
      </div>
      <h1>{title}</h1>
      <p>{message}</p>
      <span class="loading-indicator" aria-hidden="true"></span>
    </div>
  </div>
{/if}

<style>
  .launch-screen {
    box-sizing: border-box;
    display: grid;
    min-height: calc(
      100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom)
    );
    min-height: calc(
      100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom)
    );
    place-items: center;
    padding: 1.5rem;
    overflow: hidden;
    color: white;
    background:
      radial-gradient(circle at 50% 35%, rgb(255 255 255 / 14%), transparent 18rem),
      linear-gradient(145deg, #35686a, #2f5f61);
  }

  .brand {
    display: flex;
    flex-direction: column;
    align-items: center;
    transform: translateY(-3vh);
  }

  .book {
    position: relative;
    width: 5rem;
    height: 3.75rem;
    margin-bottom: 1.4rem;
    filter: drop-shadow(0 0.65rem 0.8rem rgb(30 67 69 / 22%));
  }

  .book::after {
    position: absolute;
    right: 50%;
    bottom: 0.25rem;
    width: 1px;
    height: 3rem;
    content: '';
    background: rgb(77 137 140 / 35%);
  }

  .page {
    position: absolute;
    bottom: 0;
    width: 50%;
    height: 3.4rem;
    background: #fffdf7;
  }

  .left-page {
    left: 0;
    border-radius: 0.45rem 0.15rem 0.2rem 0.45rem;
    transform: skewY(5deg);
    transform-origin: right bottom;
  }

  .right-page {
    right: 0;
    border-radius: 0.15rem 0.45rem 0.45rem 0.2rem;
    transform: skewY(-5deg);
    transform-origin: left bottom;
  }

  h1 {
    margin: 0;
    font-family: ui-rounded, 'SF Pro Rounded', system-ui, -apple-system, sans-serif;
    font-size: clamp(2rem, 8vw, 2.75rem);
    font-weight: 700;
    letter-spacing: -0.035em;
  }

  p {
    margin: 0.55rem 0 1.75rem;
    color: white;
    font-size: 0.95rem;
  }

  .loading-indicator {
    width: 1.25rem;
    height: 1.25rem;
    border: 2px solid rgb(255 255 255 / 32%);
    border-top-color: white;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .library-skeleton {
    display: grid;
    gap: 0.85rem;
    width: min(100% - 2rem, 720px);
    margin: 1.25rem auto;
  }

  .connecting {
    margin: 0;
    color: #555;
    font-size: 0.95rem;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .skeleton-card {
    display: flex;
    gap: 1rem;
    align-items: center;
    padding: 1rem;
    background: #f6f8f8;
    border: 1px solid #e6ecec;
    border-radius: 10px;
  }

  .skeleton-cover,
  .skeleton-line {
    display: block;
    background: #e3e9e9;
    border-radius: 6px;
    animation: pulse 1.4s ease-in-out infinite;
  }

  .skeleton-cover {
    flex: none;
    width: 3.25rem;
    height: 4.75rem;
  }

  .skeleton-lines {
    display: grid;
    flex: 1;
    gap: 0.6rem;
  }

  .skeleton-line {
    width: 45%;
    height: 0.85rem;
  }

  .skeleton-line.wide {
    width: 75%;
  }

  @keyframes pulse {
    50% {
      opacity: 0.55;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .loading-indicator {
      animation: none;
      border-color: rgb(255 255 255 / 55%);
    }

    .skeleton-cover,
    .skeleton-line {
      animation: none;
    }
  }
</style>
