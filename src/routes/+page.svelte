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
  const loadReadingHome = () => (readingHome ??= import('$lib/components/ReadingHome.svelte'));

  if (browser && hasPersistedSession()) void loadReadingHome();

  $effect(() => {
    if (!userId) return;
    void loadReadingHome();
  });
</script>

{#if userId && readingHome}
  {#await readingHome then { default: ReadingHome }}
    <ReadingHome {userId} />
  {/await}
{/if}
