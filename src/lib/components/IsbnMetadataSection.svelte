<script lang="ts">
  import type { Snippet } from 'svelte';
  import Input from './Input.svelte';
  import { lookupIsbn } from '../firebase/functions.ts';
  import { languageLabel } from '../../../shared/language.ts';
  import type { BookMetadata } from '../interfaces/metadata.ts';
  import { normalizeIsbn } from '../utils/isbn.ts';
  import { lookupIsbnSources, type IsbnSources } from '../utils/isbnLookup.ts';

  let {
    inputId,
    isbn = $bindable<string>(),
    error = $bindable<string>(),
    title,
    metadata,
    onresult,
    notices,
    inset = false,
  }: {
    inputId: string;
    isbn: string;
    error: string;
    title: string;
    metadata: BookMetadata;
    onresult: (sources: IsbnSources) => void;
    notices?: Snippet;
    inset?: boolean;
  } = $props();

  let lookingUp = $state(false);
  let lookupRequest = 0;

  // Discard any in-flight lookup if the modal closes and unmounts this section.
  $effect(() => () => {
    lookupRequest += 1;
  });

  async function lookupISBN() {
    if (!isbn.trim()) {
      error = 'Please enter an ISBN first';
      return;
    }
    const normalized = normalizeIsbn(isbn);
    if (normalized === null) {
      error = 'Not a valid ISBN-10 or ISBN-13 (check digit mismatch?)';
      return;
    }
    isbn = normalized;
    const request = ++lookupRequest;
    lookingUp = true;
    error = '';
    try {
      const sources = await lookupIsbnSources(normalized, {
        google: async (isbn13) => (await lookupIsbn({ isbn: isbn13 })).data,
      });
      if (request !== lookupRequest) return;
      if (sources.openLibrary === null && sources.google === null && sources.nb === null) {
        error = 'No book found for this ISBN';
        return;
      }
      onresult(sources);
    } catch (failure) {
      if (request !== lookupRequest) return;
      error = 'Failed to look up ISBN. Please try again.';
      console.error('ISBN lookup error:', failure);
    } finally {
      if (request === lookupRequest) lookingUp = false;
    }
  }
</script>

<div class="isbn-container">
  <div class="isbn-input-wrapper">
    <Input label="ISBN number (optional)" {inputId}>
      <input id={inputId} class="form-control" type="text" bind:value={isbn} placeholder="ISBN" />
    </Input>
  </div>
  <button
    type="button"
    class="lookup-button"
    onclick={lookupISBN}
    disabled={lookingUp || !isbn.trim()}>
    {lookingUp ? 'Looking up...' : 'Look up'}
  </button>
</div>

{#if notices}{@render notices()}{/if}
{#if error}<div class="lookup-error" class:inset role="alert">{error}</div>{/if}

{#if metadata.coverUrl || metadata.subjects.length > 0}
  <div class="metadata-preview" class:inset>
    {#if metadata.coverUrl}
      <img class="cover-thumb" src={metadata.coverUrl} alt="Cover of {title}" referrerpolicy="no-referrer" />
    {/if}
    <div class="metadata-text">
      {#if metadata.fiction !== null}
        <div class="fiction-label">{metadata.fiction ? 'Fiction' : 'Non-fiction'}</div>
      {/if}
      {#if metadata.subjects.length > 0}
        <div>{metadata.subjects.slice(0, 6).join(' · ')}</div>
      {/if}
      {#if metadata.publisher || metadata.publishedDate}
        <div>{[metadata.publisher, metadata.publishedDate].filter(Boolean).join(', ')}</div>
      {/if}
      {#if metadata.language}
        <div>{languageLabel(metadata.language)}</div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .isbn-container {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
  }

  .isbn-input-wrapper {
    flex: 1;
  }

  .lookup-button {
    padding: 0.375rem 0.75rem;
    background-color: #1b7179;
    color: white;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-size: 0.9rem;
    white-space: nowrap;
    height: fit-content;
    min-height: 44px;
    margin-top: 1.6rem;
  }

  .lookup-button:hover:not(:disabled) {
    background-color: #14575d;
  }

  .lookup-button:disabled {
    background-color: #6c757d;
    cursor: not-allowed;
  }

  .lookup-error {
    color: #d9534f;
    font-size: 0.85rem;
    margin-top: 0.25rem;
  }

  .metadata-preview {
    display: flex;
    gap: 0.75rem;
    align-items: flex-start;
    margin-top: 0.75rem;
    font-size: 0.85rem;
    color: #6c757d;
  }

  .inset {
    margin-inline: 2em;
  }

  .cover-thumb {
    width: 3.5rem;
    flex: 0 0 auto;
    border-radius: 3px;
  }

  .metadata-text {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .fiction-label {
    font-weight: 600;
  }
</style>
