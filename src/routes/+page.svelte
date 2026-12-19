<script lang="ts">
  import { user } from '$lib/firebase/auth.ts';
  import { Database } from '$lib/firebase/db.ts';
  import type { Book } from '$lib/interfaces/book.ts';
  import BookList from '$lib/components/BookList.svelte';
  import { addError } from '$lib/stores/errors.ts';

  // A brand-new account lands here on an empty list with no way in except
  // the button on /me. Offer the first book right here — but only once the
  // library has actually loaded and holds no book at all, finished or not:
  // the store is undefined until the first snapshot, and a flash of "add
  // your first book" over a loading list would be wrong for everyone else.
  // Keyed on the uid, not the user object: the store re-emits the same
  // account on token and verification refreshes.
  const userId = $derived($user?.uid);
  let allBooks = $state<Book[] | undefined>(undefined);
  $effect(() => {
    if (!userId) return;
    return Database.getAllBooks(userId).subscribe((books) => (allBooks = books));
  });
  const libraryEmpty = $derived(allBooks !== undefined && allBooks.length === 0);
  let firstBookModal = $state(false);
  let newBookModalModule: Promise<typeof import('$lib/components/NewBookModal.svelte') | null> | undefined = $state();
  function openFirstBookModal() {
    newBookModalModule ??= import('$lib/components/NewBookModal.svelte').catch((error: unknown) => {
      console.error('Could not load NewBookModal', error);
      newBookModalModule = undefined;
      firstBookModal = false;
      addError('Could not load the add-book dialog. Please try again.');
      return null;
    });
    firstBookModal = true;
  }
</script>

<style>
  .first-book {
    max-width: 700px;
    margin: 2rem auto;
    text-align: center;
  }

  .first-book p {
    margin-bottom: 1rem;
  }
</style>

{#if $user}
  {#if libraryEmpty}
    <div class="first-book">
      <p>Your library is empty.</p>
      <button type="button" class="btn btn-dark" onclick={openFirstBookModal}>
        Add your first book
      </button>
    </div>
  {/if}
  {#if firstBookModal && newBookModalModule}
    {#await newBookModalModule then mod}
      {#if mod}
        {@const NewBookModal = mod.default}
        <NewBookModal open={firstBookModal} onclose={() => (firstBookModal = false)} userId={$user.uid} />
      {/if}
    {/await}
  {/if}
  <BookList finished={false} userId={$user.uid} />
{/if}
