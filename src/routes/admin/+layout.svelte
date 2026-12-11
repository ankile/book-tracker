<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import { auth, user } from '$lib/firebase/auth.ts';
  import { adminCatalogOwner, startAdminPrefetch } from '$lib/admin.ts';
  import { isConfirmedOperator } from '$lib/admin-gate.ts';

  let { children }: { children: Snippet } = $props();

  // Checked once per entry into the console (src/lib/admin-gate.ts). The app
  // shell around it is already drawn; the console itself, and its catalog
  // listeners, wait for the answer.
  const access = isConfirmedOperator(auth);
  let confirmed = $state(false);
  // A failed check is shown by the {#await} below.
  access.then((operator) => { confirmed = operator; }, () => {});

  // Catalog child pages share one owner; /admin/users uses its callable only.
  // Sign-out, account changes and leaving the catalog release the listener.
  const catalogOwner = $derived(confirmed ? adminCatalogOwner($user?.uid, page.route.id) : undefined);
  $effect(() => startAdminPrefetch(catalogOwner));
</script>

{#await access then operator}
  {#if operator}
    {@render children()}
  {:else}
    <h1>404</h1>
    <p>Not Found</p>
  {/if}
{:catch error}
  <p>Could not check access to the admin console ({error instanceof Error ? error.message : String(error)}).</p>
{/await}
