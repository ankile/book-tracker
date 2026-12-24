<script lang="ts" module>
  import type { PlannedAuthor } from '../../interfaces/readingPlan.ts';
  import type { CatalogSelection } from '../../interfaces/catalog.ts';
  import type { BookMetadata } from '../../interfaces/metadata.ts';

  export interface PlannedEntryFields {
    title: string;
    authors: PlannedAuthor[];
    pageCount: number | null;
    isbn: string;
    metadata: BookMetadata;
    catalogLink: CatalogSelection | null;
  }
</script>

<script lang="ts">
  // Add or edit a planned book. The same catalog search, ISBN lookup and
  // author chips as the add-book modal, through the shared CatalogDraft and
  // completeBookDraft; a title alone is enough to save an intention.
  import AuthorInput from '../AuthorInput.svelte';
  import CatalogMatchPanel from '../CatalogMatchPanel.svelte';
  import Input from '../Input.svelte';
  import IsbnMetadataSection from '../IsbnMetadataSection.svelte';
  import ModalCard from '../ModalCard.svelte';
  import NewAuthorDetails from '../NewAuthorDetails.svelte';
  import { CatalogDraft } from '../catalogDraft.svelte.ts';
  import { Database } from '../../firebase/db.ts';
  import { user } from '../../firebase/auth.ts';
  import { catalogAddEdition, catalogCreate } from '../../firebase/functions.ts';
  import type { Author, AuthorChip } from '../../interfaces/author.ts';
  import type { Book } from '../../interfaces/book.ts';
  import type { CatalogSearchResult } from '../../interfaces/catalog.ts';
  import type { PlannedEntry } from '../../interfaces/readingPlan.ts';
  import { splitPersonName } from '../../utils/authors.ts';
  import { completeBookDraft } from '../../utils/bookDraft.ts';
  import { applyCatalogFill, applyIsbnFill, MAX_BOOK_AUTHORS } from '../../utils/bookForm.ts';
  import { EMPTY_METADATA } from '../../utils/bookMetadata.ts';
  import { buildCatalogSearchRequest, linkedBooksForWork } from '../../utils/catalogClient.ts';
  import { normalizeIsbn } from '../../utils/isbn.ts';
  import type { IsbnSources } from '../../utils/isbnLookup.ts';
  import { acceptReportedWrite } from '../../utils/offlineWrite.ts';
  import { validateBookTitle } from '../../utils/validation.ts';

  let { open, userId, entry = null, plannedEntries, onsave, onclose }: {
    open: boolean;
    userId: string;
    entry?: PlannedEntry | null;
    plannedEntries: PlannedEntry[];
    onsave: (fields: PlannedEntryFields) => Promise<void>;
    onclose: () => void;
  } = $props();

  let authorChips = $state<AuthorChip[]>([]);
  let authorList = $state<Author[]>([]);
  let authorsLoaded = $state(false);
  $effect(() => {
    if (!open || !userId) return;
    const unsubscribe = Database.getAuthors().subscribe((authors) => {
      if (authors === undefined) return;
      authorList = authors;
      authorsLoaded = true;
    });
    return () => {
      unsubscribe();
      authorList = [];
      authorsLoaded = false;
    };
  });
  let allBooks = $state<Book[]>([]);
  $effect(() => {
    if (!open || !userId) return;
    return Database.getAllBooks(userId).subscribe((books) => {
      if (books !== undefined) allBooks = books;
    });
  });
  let online = $state(true);
  $effect(() => {
    const update = () => (online = navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  });

  let title = $state('');
  let pageCount = $state<number | null | undefined>(undefined);
  let isbn = $state('');
  let metadata = $state<BookMetadata>({ ...EMPTY_METADATA });
  const catalog = new CatalogDraft();
  let error = $state('');
  let settling = $state(false);
  let write = $state({ accepted: false });
  let request = 0;

  // Invalidate any in-flight save or catalog lookup when this modal unmounts
  // so a destroyed dialog can never save stale edits.
  $effect(() => () => {
    request += 1;
    catalog.reset();
  });

  // Seed once per opened entry; a reopen for a different entry reseeds.
  let seededFor: string | null | undefined;
  $effect(() => {
    if (!open) {
      seededFor = undefined;
      authorChips = [];
      write.accepted = false;
      request += 1;
      settling = false;
      error = '';
      catalog.reset();
      return;
    }
    const id = entry?.id ?? null;
    if (seededFor === id) return;
    request += 1;
    seededFor = id;
    title = entry?.title ?? '';
    pageCount = entry?.pageCount ?? undefined;
    isbn = entry?.isbn ?? '';
    metadata = entry === null ? { ...EMPTY_METADATA } : {
      coverUrl: entry.coverUrl, publisher: entry.publisher, publishedDate: entry.publishedDate,
      subjects: entry.subjects, fiction: entry.fiction, language: entry.language,
    };
    authorChips = entry === null ? [] : entry.authors.map((author) => (
      author.id === null ? { id: null, name: author.name, kind: 'person', ...splitPersonName(author.name) } : { id: author.id, name: author.name }
    ));
    catalog.seed(entry?.catalogLink ?? null, entry?.catalogLink?.matchMethod === 'isbn' ? normalizeIsbn(entry.isbn) : null);
    error = '';
  });

  const catalogAuthorNames = $derived(authorChips.map((chip) => chip.name).filter(Boolean));
  $effect(() => {
    if (!open || !authorsLoaded) return;
    const search = buildCatalogSearchRequest({ isbn, title, authorNames: catalogAuthorNames });
    return catalog.sync(search, online, (exact) => selectCatalogResult(exact, false));
  });

  // Books already in the library and intentions already in the plan for
  // the chosen work, so a duplicate is a choice rather than an accident.
  const duplicateBooks = $derived(catalog.selectedResult === null
    ? []
    : linkedBooksForWork(allBooks, catalog.selectedResult.work, null));
  const duplicatePlanned = $derived.by(() => {
    const work = catalog.selectedResult?.work;
    if (work === undefined) return [];
    const ids = new Set([work.workId, ...work.mergedFrom]);
    return plannedEntries.filter((planned) => planned.id !== entry?.id && planned.catalogLink !== null && ids.has(planned.catalogLink.workId));
  });
  const isbnMatches = $derived.by(() => {
    const normalized = normalizeIsbn(isbn);
    if (normalized === null) return [];
    return allBooks.filter((book) => normalizeIsbn(book.isbn) === normalized);
  });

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

  function plannedAuthors(chips: AuthorChip[]): PlannedAuthor[] {
    return chips.map((chip) => ({ id: chip.id, name: chip.name }));
  }

  async function submit() {
    if (settling) return;
    error = '';
    if ($user && !$user.emailVerified) {
      error = 'Verify your email address to plan books.';
      return;
    }
    if (!authorsLoaded) {
      error = 'Authors loading.';
      return;
    }
    const titleResult = validateBookTitle(title);
    if (!titleResult.valid) {
      error = titleResult.message;
      return;
    }
    if (authorChips.length > MAX_BOOK_AUTHORS) {
      error = `A book may reference at most ${MAX_BOOK_AUTHORS} authors.`;
      return;
    }
    if (authorChips.some((chip) => chip.id !== null && 'unresolved' in chip)) {
      error = 'Remove each unresolved author and select or create a replacement before saving.';
      return;
    }
    // A cleared number input binds as null; an untouched one as undefined.
    const pages = pageCount === null || pageCount === undefined ? null : Number(pageCount);
    if (pages !== null && (!Number.isInteger(pages) || pages <= 0)) {
      error = 'Page count must be a positive whole number, or left empty.';
      return;
    }
    const trimmedIsbn = normalizeIsbn(isbn) ?? isbn.trim();
    if (trimmedIsbn.length > 32) {
      error = 'ISBN must be at most 32 characters — enter just the number.';
      return;
    }
    let chips = authorChips;
    let link = $state.snapshot(catalog.selection);
    // Online, new authors are minted and the catalog link completed the way
    // a book's would be; offline, typed names are kept as names and the
    // link stays as chosen, so a title is always enough to save.
    if (online) {
      const current = ++request;
      settling = true;
      const completion = await completeBookDraft({
        online,
        authorChips,
        catalogSelection: link,
        selectedWorkLanguage: catalog.selectedResult?.work.language ?? '',
        catalogChoiceTouched: catalog.choiceTouched,
        title: titleResult.title,
        isbn: trimmedIsbn,
        pageCount: pages,
        metadata: $state.snapshot(metadata),
      }, {
        resolveAuthors: (toResolve) => Database.resolveBookAuthors(toResolve),
        addEdition: catalogAddEdition,
        createWork: catalogCreate,
        cancelled: () => !open || current !== request,
      });
      settling = false;
      if (!open || current !== request) return;
      if (!completion.ok) {
        error = completion.message;
        return;
      }
      chips = completion.authorChips;
      link = completion.catalogSelection;
      authorChips = chips;
      catalog.selection = link;
      catalog.choiceTouched = completion.catalogChoiceTouched;
    }
    const fields: PlannedEntryFields = {
      title: titleResult.title,
      authors: plannedAuthors(chips),
      pageCount: pages,
      isbn: trimmedIsbn,
      metadata: $state.snapshot(metadata),
      catalogLink: link,
    };
    void acceptReportedWrite(
      write,
      () => onsave(fields),
      onclose,
      (failure) => { error = failure instanceof Error ? failure.message : String(failure); },
    );
  }
</script>

<style>
  .space {
    height: 1em;
  }

  .hint {
    color: #53636a;
    font-size: 0.85rem;
    margin: 0.25rem 2em 0;
  }
</style>

<ModalCard
  {open}
  onclose={() => onclose()}
  header={entry === null ? 'Add to plan' : 'Edit planned book'}
  primaryText={entry === null ? 'Add to plan' : 'Save changes'}
  primaryDisabled={!authorsLoaded || settling || write.accepted}
  primaryAction={submit}>
  <Input label="Book title" inputId="plan-title">
    <input id="plan-title" class="form-control" type="text" bind:value={title} placeholder="Book title" />
  </Input>

  <div class="space"></div>

  <Input label="Author (optional)" inputId="plan-author">
    <AuthorInput bind:chips={authorChips} authors={authorList} inputId="plan-author" disabled={settling} />
  </Input>

  <NewAuthorDetails bind:chips={authorChips} disabled={settling} />

  <div class="space"></div>

  <Input label="Page count (optional)" inputId="plan-page-count">
    <input id="plan-page-count" class="form-control" type="number" inputmode="numeric" min="1" bind:value={pageCount} placeholder="Add it later if you don't know" />
  </Input>
  <p class="hint">Without a page count the book keeps its place but has no finish date yet.</p>

  <div class="space"></div>

  <IsbnMetadataSection
    inputId="plan-isbn"
    inset
    bind:isbn
    bind:error
    {title}
    {metadata}
    onresult={applyLookupResult}>
    {#snippet notices()}
      {#if isbnMatches.length > 0}
        <p class="hint" role="status">You already have {isbnMatches.map((book) => book.title).join(', ')} with this ISBN.</p>
      {/if}
      {#if duplicatePlanned.length > 0}
        <p class="hint" role="status">Already in your plan: {duplicatePlanned.map((planned) => planned.title).join(', ')}.</p>
      {/if}
    {/snippet}
  </IsbnMetadataSection>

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
</ModalCard>
