<script lang="ts">
  import ModalCard from "$lib/components/ModalCard.svelte";
  import Input from "$lib/components/Input.svelte";
  import AuthorInput from "$lib/components/AuthorInput.svelte";
  import CatalogMatchPanel from "$lib/components/CatalogMatchPanel.svelte";
  import NewAuthorDetails from "$lib/components/NewAuthorDetails.svelte";
  import IsbnMetadataSection from "$lib/components/IsbnMetadataSection.svelte";

  import { Database } from "../firebase/db.ts";
  import { user } from "../firebase/auth.ts";
  import { editableBookAuthorChips } from "../utils/authors.ts";
  import { normalizeIsbn } from "../utils/isbn.ts";
  import { EMPTY_METADATA } from "../utils/bookMetadata.ts";
  import { catalogAddEdition, catalogCreate } from "../firebase/functions.ts";
  import { CatalogDraft } from "./catalogDraft.svelte.ts";
  import { completeBookDraft } from "../utils/bookDraft.ts";
  import type { Author, AuthorChip } from "../interfaces/author.ts";
  import type { Book } from "../interfaces/book.ts";
  import type { BookMetadata } from "../interfaces/metadata.ts";
  import type {
    CatalogSearchResult,
    CatalogSelection,
  } from "../interfaces/catalog.ts";
  import {
    applyCatalogFill,
    applyIsbnFill,
    bookDeletionPolicy,
    executeBookWrite,
    prepareBookWrite,
  } from "../utils/bookForm.ts";
  import type { IsbnSources } from "../utils/isbnLookup.ts";
  import { acceptReportedWrite } from "../utils/offlineWrite.ts";
  import { buildCatalogSearchRequest, linkedBooksForWork } from '../utils/catalogClient.ts';

  let {
    open, userId, book = null, onclose,
  }: { open: boolean; userId: string; book?: Book | null; onclose: () => void } = $props();

  let authorChips = $state<AuthorChip[]>([]);
  // Existing authors for autocomplete and chip seeding; the listener only
  // lives while the modal is open. undefined from the store means still
  // loading (near-instant from the persistent cache, even offline).
  let authorList = $state<Author[]>([]);
  let authorsLoaded = $state(false);
  $effect(() => {
    if (!open || !userId) return;
    const store = Database.getAuthors();
    const unsubscribeStore = store.subscribe((authors) => {
      if (authors === undefined) return;
      authorList = authors;
      authorsLoaded = true;
    });
    return () => {
      unsubscribeStore();
      authorList = [];
      authorsLoaded = false;
    };
  });
  let title = $state("");
  let pageCount = $state<number | null | undefined>(undefined);
  let currentPage = $state<number | null | undefined>(1);
  let isbn = $state("");
  // ISBN-derived metadata (bookMetadata.ts shape). Seeded from the book in
  // edit mode so saving without a fresh lookup preserves what's stored.
  let metadata = $state<BookMetadata>({ ...EMPTY_METADATA });
  let allBooks = $state<Book[]>([]);
  // Catalog search and selection (catalogDraft.svelte.ts), shared with the
  // to-read planner's add flow.
  const catalog = new CatalogDraft();
  let online = $state(true);

  $effect(() => {
    if (!open || !userId) return;
    const store = Database.getAllBooks(userId);
    return store.subscribe((books) => {
      if (books !== undefined) allBooks = books;
    });
  });

  $effect(() => {
    const updateOnline = () => (online = navigator.onLine);
    updateOnline();
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
    return () => {
      window.removeEventListener('online', updateOnline);
      window.removeEventListener('offline', updateOnline);
    };
  });

  let isEditMode = $derived(!!book);
  let deletionPolicy = $derived(book === null ? null : bookDeletionPolicy(book.activeTimer));
  let lookupError = $state("");
  let bookWrite = $state({ accepted: false });
  let resolvingAuthors = $state(false);
  let creatingWork = $state(false);
  let authorResolutionRequest = 0;
  const unresolvedAuthorCount = $derived(authorChips.filter(
    (chip) => chip.id !== null && 'unresolved' in chip,
  ).length);

  // Seed every modal session, including a fresh add after the component was
  // closed without being unmounted on /me. A plain sentinel avoids tracking
  // bookkeeping while still letting a different edited book reseed in place.
  let seededFormBookId: string | null | undefined;
  $effect(() => {
    if (!open) {
      seededFormBookId = undefined;
      return;
    }
    const bookId = book?.id ?? null;
    if (seededFormBookId === bookId) return;
    seededFormBookId = bookId;
    title = book?.title ?? "";
    pageCount = book?.pageCount;
    currentPage = book?.currentPage ?? 1;
    isbn = book?.isbn ?? "";
    metadata = {
      coverUrl: book?.coverUrl ?? "",
      publisher: book?.publisher ?? "",
      publishedDate: book?.publishedDate ?? "",
      subjects: book?.subjects ?? [],
      fiction: book?.fiction ?? null,
      language: book?.language ?? "",
    };
    const storedLink: CatalogSelection | null = book?.workId
      ? {
        workId: book.workId,
        editionId: book.editionId,
        // Existing migration/admin links keep their stored matchMethod
        // because prepareBookWrite omits an unchanged link patch.
        matchMethod: 'catalog-choice',
      }
      : null;
    catalog.seed(storedLink, book?.matchMethod === 'isbn' ? normalizeIsbn(book.isbn) : null);
    lookupError = "";
  });

  // Chips seed separately from the plain fields: resolving authorIds
  // needs the shared author catalog, and the seed must run exactly once per opened
  // book so a later authors snapshot can't wipe in-progress edits.
  // Plain variable, not $state — bookkeeping the effect must not track.
  let seededBookId: string | null | undefined;
  // Invalidate any in-flight author resolution or catalog lookup on unmount.
  $effect(() => () => {
    authorResolutionRequest += 1;
    catalog.reset();
  });
  $effect(() => {
    if (!open) {
      authorResolutionRequest += 1;
      resolvingAuthors = false;
      bookWrite.accepted = false;
      seededBookId = undefined;
      authorChips = [];
      lookupError = "";
      catalog.reset();
      return;
    }
    if (!authorsLoaded) return;
    const bookId = book?.id ?? null;
    if (seededBookId === bookId) return;
    seededBookId = bookId;
    if (book === null) {
      authorChips = [];
      return;
    }
    const seeded = editableBookAuthorChips(book, authorList);
    authorChips = seeded.chips;
    for (const reference of seeded.unresolved) {
      console.error(`Cannot resolve author reference ${reference.id}: ${reference.problem}`);
    }
  });

  const catalogAuthorNames = $derived(authorChips.map((chip) => chip.name).filter(Boolean));
  const duplicateBooks = $derived(
    catalog.selectedResult === null
      ? []
      : linkedBooksForWork(allBooks, catalog.selectedResult.work, book?.id ?? null),
  );

  $effect(() => {
    if (!open || !authorsLoaded) return;
    const request = buildCatalogSearchRequest({isbn, title, authorNames: catalogAuthorNames});
    return catalog.sync(request, online, (exact) => selectCatalogResult(exact, false));
  });

  // A chosen result fills what the form still lacks; the catalog side of
  // the choice lives in the draft.
  function selectCatalogResult(result: CatalogSearchResult, touched = true) {
    catalog.select(result, touched, isbn);
    const filled = applyCatalogFill({ title, authorChips, pageCount, metadata }, result, authorList);
    title = filled.title;
    authorChips = filled.authorChips;
    pageCount = filled.pageCount;
    metadata = filled.metadata;
    if (filled.truncatedAuthorsMessage !== null) catalog.message = filled.truncatedAuthorsMessage;
  }

  function applyLookupResult(sources: IsbnSources) {
    const filled = applyIsbnFill({ title, authorChips, pageCount, metadata }, sources, authorList);
    if (filled === null) return;
    title = filled.title;
    authorChips = filled.authorChips;
    pageCount = filled.pageCount;
    metadata = filled.metadata;
  }

  async function handleSubmit() {
    if (resolvingAuthors) return;
    lookupError = "";
    // The shared author list is readable by verified accounts only, so for
    // an unverified account the listener never delivers and "loading" would
    // be a lie the user cannot act on.
    if ($user && !$user.emailVerified) {
      lookupError = 'Verify your email address to add or edit books.';
      return;
    }
    if (!authorsLoaded) {
      lookupError = 'Authors loading.';
      return;
    }
    // Re-run after every step that can change the draft (author resolution,
    // catalog creation): each one rewrites state the write depends on.
    const preparedWrite = () => prepareBookWrite({
      userId,
      book,
      authorChips,
      title,
      pageCount,
      currentPage,
      isbn,
      metadata: $state.snapshot(metadata),
      catalogSelection: $state.snapshot(catalog.selection),
      catalogSelectionTouched: catalog.choiceTouched,
      catalogSelectionIsbn13: catalog.automaticIsbn13,
    });
    let prepared = preparedWrite();
    if (!prepared.valid) {
      lookupError = prepared.message;
      return;
    }
    // New authors, a missing edition and an unmatched work are settled
    // over the network first (utils/bookDraft.ts); the draft stays for a
    // retry when any step fails.
    const request = ++authorResolutionRequest;
    const completion = await completeBookDraft({
      online,
      authorChips,
      catalogSelection: $state.snapshot(catalog.selection),
      selectedWorkLanguage: catalog.selectedResult?.work.language ?? '',
      catalogChoiceTouched: catalog.choiceTouched,
      title: prepared.write.input.title,
      isbn: prepared.write.input.isbn,
      pageCount: prepared.write.input.pageCount,
      metadata: $state.snapshot(metadata),
    }, {
      resolveAuthors: (chips) => Database.resolveBookAuthors(chips),
      addEdition: catalogAddEdition,
      createWork: catalogCreate,
      cancelled: () => !open || request !== authorResolutionRequest,
    }, (phase) => {
      resolvingAuthors = phase === 'authors';
      creatingWork = phase === 'catalog';
    });
    if (!open || request !== authorResolutionRequest) return;
    if (!completion.ok) {
      lookupError = completion.message;
      return;
    }
    authorChips = completion.authorChips;
    catalog.selection = completion.catalogSelection;
    catalog.choiceTouched = completion.catalogChoiceTouched;
    prepared = preparedWrite();
    if (!prepared.valid) {
      lookupError = prepared.message;
      return;
    }
    // The SDK has accepted the mutation into its offline queue once the
    // wrapped method returns its promise. Close now; waiting for that promise
    // would leave the modal open until server acknowledgement after reconnect.
    // reportWriteFailures surfaces a later rejection in the global banner.
    void acceptReportedWrite(
      bookWrite,
      () => executeBookWrite(Database, prepared.write),
      onclose,
      (error) => {
        lookupError = error instanceof Error ? error.message : String(error);
      },
    );
  }

  function handleDelete() {
    if (book === null) throw new Error('Cannot delete a book before it is loaded.');
    const policy = bookDeletionPolicy(book.activeTimer);
    if (!policy.allowed) {
      lookupError = policy.guidance;
      return;
    }
    const confirmed = confirm(`Are you sure you want to delete "${book.title}"? This will delete all reading sessions for this book.`);
    if (confirmed) {
      // Not awaited: offline, the promise only resolves after reconnect,
      // but the local cache removes the book from the list instantly. A
      // flush-time rejection surfaces via the global error banner.
      void Database.deleteBook(userId, book.id, book.title, book.activeTimer);
      onclose();
    }
  }

</script>

<style>
  .space {
    height: 1em;
  }

  .delete-button {
    background: none;
    border: none;
    color: #d9534f;
    cursor: pointer;
    font-size: 0.9rem;
    text-decoration: underline;
    padding: 0;
    margin-top: 1rem;
  }

  .delete-button:hover {
    color: #c9302c;
  }

  .delete-button:disabled,
  .delete-button:disabled:hover {
    color: #6c757d;
    cursor: not-allowed;
    text-decoration: none;
  }

  .delete-note {
    color: #6c757d;
    font-size: 0.85rem;
    margin-top: 0.4rem;
  }

  .lookup-error {
    color: #d9534f;
    font-size: 0.85rem;
    margin-top: 0.25rem;
  }
</style>

<ModalCard
  {open}
  onclose={() => onclose()}
  header={isEditMode ? 'Edit book' : 'Add new book'}
  primaryText={isEditMode ? 'Update book' : 'Add book'}
  primaryDisabled={!authorsLoaded || resolvingAuthors || creatingWork || bookWrite.accepted}
  primaryAction={handleSubmit}>
  <Input label="Author" inputId="author">
    <AuthorInput bind:chips={authorChips} authors={authorList} inputId="author" disabled={resolvingAuthors} />
  </Input>

  {#if unresolvedAuthorCount > 0}
    <div class="lookup-error" role="alert">
      This book has {unresolvedAuthorCount} unresolved author {unresolvedAuthorCount === 1 ? 'reference' : 'references'}.
      Remove each marked chip and select or create a replacement before saving.
    </div>
  {/if}

  <NewAuthorDetails bind:chips={authorChips} disabled={resolvingAuthors} />

  <div class="space"></div>

  <Input label="Book title" inputId="title">
    <input id="title" class="form-control" type="text" bind:value={title} placeholder="Book title" />
  </Input>

  <div class="space"></div>

  <Input label="Your edition's page count" inputId="pageCount">
    <input
      id="pageCount"
      class="form-control"
      type="number"
      inputmode="numeric"
      bind:value={pageCount}
      placeholder="How many pages are there?" />
  </Input>

  <div class="space"></div>

  <Input label="Current page" inputId="currentPage">
    <input
      id="currentPage"
      class="form-control"
      type="number"
      inputmode="numeric"
      bind:value={currentPage}
      placeholder="Have you already started reading?" />
  </Input>

  <div class="space"></div>

  <IsbnMetadataSection
    inputId="isbn"
    bind:isbn
    bind:error={lookupError}
    {title}
    {metadata}
    onresult={applyLookupResult} />

  <CatalogMatchPanel
    suggestions={catalog.results}
    selected={catalog.selection}
    selectedResult={catalog.selectedResult}
    duplicates={duplicateBooks}
    loading={catalog.loading}
    {online}
    message={catalog.message}
    onselect={selectCatalogResult}
    onremove={() => catalog.remove()} />

  {#if isEditMode}
    <button
      type="button"
      class="delete-button"
      onclick={handleDelete}
      disabled={deletionPolicy !== null && !deletionPolicy.allowed}
      aria-describedby={deletionPolicy !== null && !deletionPolicy.allowed
        ? 'delete-book-guidance'
        : undefined}>
      Delete this book
    </button>
    {#if deletionPolicy !== null && !deletionPolicy.allowed}
      <div id="delete-book-guidance" class="delete-note">
        {deletionPolicy.guidance}
      </div>
    {/if}
  {/if}
</ModalCard>
