<script lang="ts">
  import { browser } from '$app/environment';
  import { user, hasPersistedSession } from '$lib/firebase/auth.ts';

  // Keyed on the uid, not the user object: the store re-emits the same
  // account on token and verification refreshes.
  const userId = $derived($user?.uid);

  // ReadingHome pulls in Firestore, db.ts, and BookList. Deferring its import
  // keeps signed-out / visits off Firestore and IndexedDB, while preloading
  // immediately for returning sessions avoids adding a waterfall.
  let readingHome: Promise<typeof import('$lib/components/ReadingHome.svelte')> | undefined = $state();
  const loadReadingHome = () => {
    readingHome ??= import('$lib/components/ReadingHome.svelte').catch((error: unknown) => {
      readingHome = undefined;
      throw error;
    });
    return readingHome;
  };

  if (browser && hasPersistedSession()) void loadReadingHome().catch(() => {});

  $effect(() => {
    if (!userId) return;
    void loadReadingHome().catch(() => {});
  });
</script>

{#if userId && readingHome}
  {#await readingHome then { default: ReadingHome }}
    <ReadingHome {userId} />
  {:catch error}
    <p class="load-failed">
      Your reading list could not load ({error instanceof Error ? error.message : String(error)}).
      <button type="button" class="btn btn-sm btn-outline-dark" onclick={() => { void loadReadingHome().catch(() => {}); }}>Retry</button>
    </p>
  {/await}
{/if}
