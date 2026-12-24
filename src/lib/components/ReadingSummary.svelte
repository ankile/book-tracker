<script lang="ts">
  import type { Book } from '../interfaces/book.ts';
  import type { PaceIndex, WordEstimates } from '../utils/paceEstimate.ts';
  import { readingSummary } from '../utils/readingSummary.ts';
  import { formatReadingTime } from '../utils/format.ts';
  import BookSummary from './BookSummary.svelte';

  // The whole library, finished books included, lends a pace to books
  // without sessions (utils/paceEstimate.ts), in words where Word Counter
  // measured the editions.
  let { books, library, estimates, paces }: { books: Book[]; library: Book[]; estimates: WordEstimates; paces?: PaceIndex } = $props();
  const stats = $derived(readingSummary(books, library, estimates, paces));
</script>

<BookSummary
  label="Currently reading summary"
  testId="reading-summary"
  stats={[
    { label: 'Currently reading', value: stats.count + (stats.count === 1 ? ' book' : ' books') },
    { label: 'Overall completion', value: stats.completion.toFixed(1) + '%' },
    { label: 'Pages remaining', value: stats.pagesLeft.toLocaleString() },
    { label: 'Time read', value: formatReadingTime(stats.minutesRead) },
    {
      label: 'Est. reading left',
      value: stats.unknownBooks === stats.count ? 'Not enough data' : formatReadingTime(stats.minutesLeft) + (stats.unknownBooks ? ' +' : ''),
      tooltip: stats.borrowedBooks > 0 && stats.unknownBooks < stats.count
        ? `${stats.borrowedBooks} ${stats.borrowedBooks === 1 ? 'book has' : 'books have'} no sessions yet and ${stats.borrowedBooks === 1 ? 'is' : 'are'} estimated from your pace on other books`
        : undefined,
    },
  ]}
  completion={stats.completion}
/>
