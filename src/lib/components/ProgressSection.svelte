<script lang="ts">
  // In-progress books: projected finish dates for the active ones, the
  // dusty shelf for the stalled ones, and the finish-habit summary line.
  import {
    projectedFinishes,
    dustyShelf,
    DUSTY_SHELF_DAYS,
    daysToFinishSummary,
    completionRate,
  } from '$lib/utils/sessions.ts';
  import type { DustyBookView, ProjectionBookView } from '$lib/utils/sessions.ts';
  import type { BookTimeline } from '$lib/interfaces/analytics.ts';
  import type { BookUpdateView } from '$lib/interfaces/reading.ts';

  // Two clocks. How long ago a book was read and when it will be finished
  // are elapsed time: `sessions`, `books` and `timelines` carry the
  // instants as they are, and are measured against now. How many days a
  // finished book took is a count of reading days: `calendar` is the same
  // timelines on the reading clock (utils/readingZones.ts). Both are
  // page-level buildBookTimelines results, computed once.
  let {
    sessions = [], books = [], timelines = new Map(), calendar = timelines,
  }: {
    sessions?: readonly BookUpdateView[];
    books?: (DustyBookView & ProjectionBookView)[];
    timelines?: Map<string, BookTimeline>;
    calendar?: Map<string, BookTimeline>;
  } = $props();

  const now = $derived.by(() => {
    // Recomputed whenever the listeners tick; good enough for day math.
    void sessions;
    return new Date();
  });
  const projections = $derived(projectedFinishes(books, timelines, sessions, now));
  const active = $derived(projections.filter((p) => p.projectedDate !== null).slice(0, 8));
  const dusty = $derived(dustyShelf(books, timelines, now).filter((b) => b.daysSince > DUSTY_SHELF_DAYS).slice(0, 5));
  const finishSummary = $derived(daysToFinishSummary(books, calendar));
  const rate = $derived(completionRate(books, timelines));

  const formatProjection = (date: Date | null) =>
    (date ?? new Date()).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      ...(date !== null && date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    });

  const formatAgo = (days: number) => {
    if (days < 30) return `${days} days ago`;
    if (days < 365) return `${Math.round(days / 30)} months ago`;
    return `${(days / 365).toFixed(1)} years ago`;
  };
</script>

<style>
  .section {
    background: white;
    padding: 2rem;
    border-radius: 5px;
    box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);
    margin-bottom: 2rem;
  }

  .basis {
    margin: 0 0 0.75rem;
    font-size: 0.8rem;
    color: #53636a;
    line-height: 1.5;
  }

  .basis a {
    color: #1b7179;
  }

  h2 {
    font-size: 1.5rem;
    color: #333;
    margin: 0 0 0.25rem 0;
  }

  .summary {
    font-size: 0.9rem;
    color: #666;
    margin: 0 0 1.25rem 0;
  }

  .columns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2rem;
  }

  h3 {
    font-size: 1rem;
    color: #333;
    margin: 0 0 0.5rem 0;
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 1rem;
    padding: 0.35rem 0;
    border-bottom: 1px solid #f0f0f0;
    font-size: 0.95rem;
  }

  li:last-child {
    border-bottom: none;
  }

  .book-title {
    font-style: italic;
    color: #555;
    min-width: 0;
  }

  .book-detail {
    color: #999;
    font-size: 0.85rem;
    white-space: nowrap;
  }

  .empty {
    color: #999;
    font-size: 0.9rem;
  }

  @media (max-width: 768px) {
    .section {
      padding: 1.25rem;
    }

    .columns {
      grid-template-columns: 1fr;
      gap: 1.25rem;
    }
  }
</style>

{#if books.some((book) => !book.finished)}
  <div class="section">
    <h2>In Progress</h2>
    {#if finishSummary}
      <p class="summary">
        You finish a book in a median of {finishSummary.medianDays} days, reading on
        {finishSummary.medianActiveDays} of them{rate !== null
          ? ` — and finish ${Math.round(rate * 100)}% of the books you start`
          : ''}.
      </p>
    {/if}
    <div class="columns">
      <div>
        <h3>On deck</h3>
        <p class="basis">
          Independent estimates: each book gets your whole daily reading time from the
          last 30 days at its own measured pace, so they overlap. For one ordered plan,
          see <a href="/to-read">To read</a>.
        </p>
        {#if active.length > 0}
          <ul>
            {#each active as book}
              <li>
                <span class="book-title">{book.title}</span>
                <span class="book-detail">
                  {book.percentComplete}% · ~{formatProjection(book.projectedDate)}
                </span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="empty">No recent activity to project from.</p>
        {/if}
      </div>
      <div>
        <h3>Dusty shelf</h3>
        {#if dusty.length > 0}
          <ul>
            {#each dusty as book}
              <li>
                <span class="book-title">{book.title}</span>
                <span class="book-detail">
                  {book.percentComplete}% · {formatAgo(book.daysSince)}
                </span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="empty">Nothing gathering dust — every open book has recent activity.</p>
        {/if}
      </div>
    </div>
  </div>
{/if}
