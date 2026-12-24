<script lang="ts">
  import { AUTHOR_KINDS } from '../utils/authors.ts';
  import type { AuthorChip } from '../interfaces/author.ts';

  // Each new author gets its parts confirmed at entry: the last-token
  // split is only a prefill, so "Le Guin"-style surnames are fixed in
  // the box, not by a heuristic later. Existing authors need nothing.
  let { chips = $bindable<AuthorChip[]>(), disabled = false }: {
    chips: AuthorChip[];
    disabled?: boolean;
  } = $props();
</script>

{#each chips.filter((c) => c.id === null) as chip (chip)}
  <div class="new-author-detail">
    <select
      class="form-select detail-kind"
      aria-label={`Kind of new author ${chip.name}`}
      {disabled}
      bind:value={chip.kind}>
      {#each AUTHOR_KINDS as kind (kind)}
        <option value={kind}>{kind}</option>
      {/each}
    </select>
    {#if chip.kind === 'person'}
      <input
        type="text"
        class="form-control"
        placeholder="First name(s)"
        aria-label={`First name(s) of ${chip.name}`}
        {disabled}
        bind:value={chip.givenName} />
      <input
        type="text"
        class="form-control"
        placeholder="Last name"
        aria-label={`Last name of ${chip.name}`}
        required
        {disabled}
        bind:value={chip.familyName} />
    {:else}
      <input
        type="text"
        class="form-control"
        placeholder="Name"
        aria-label={`Name of ${chip.name}`}
        required
        {disabled}
        bind:value={chip.name} />
    {/if}
  </div>
{/each}

<style>
  .new-author-detail {
    display: flex;
    gap: 0.4rem;
    margin: 0.4rem 2em 0;
  }

  .new-author-detail .detail-kind {
    flex: 0 0 auto;
    width: auto;
  }

  .new-author-detail input {
    min-width: 0;
  }
</style>
