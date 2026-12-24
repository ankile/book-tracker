export interface StoredProgressUpdate {
  id: string;
  data: Record<string, unknown>;
}

export interface ReadingProgressSourceFinding {
  cls: string;
  detail: string;
}

// Audit is intentionally distinct from planning: an explicit null is a valid
// persisted baseline, but nonzero progress without an establishing row needs
// operator review before that baseline is accepted.
export function auditReadingProgressSource(
  book: Record<string, unknown>,
  updates: readonly StoredProgressUpdate[],
): ReadingProgressSourceFinding[] {
  const source = book.currentPageUpdateId;
  if (source !== undefined && source !== null &&
      (typeof source !== 'string' || source.length === 0)) {
    return [{
      cls: 'book.progress-source-bad-shape',
      detail: JSON.stringify(source),
    }];
  }
  if (typeof source === 'string') {
    const current = updates.find((update) => update.id === source);
    if (current === undefined) {
      return [{ cls: 'book.progress-source-missing', detail: source }];
    }
    if (current.data.toPage !== book.currentPage) {
      return [{
        cls: 'book.progress-source-page-mismatch',
        detail: `${source}:${String(current.data.toPage)} != ${String(book.currentPage)}`,
      }];
    }
    return [];
  }
  if (source !== null) return [];

  const matching = updates
    .filter((update) => update.data.toPage === book.currentPage)
    .map((update) => update.id)
    .sort();
  if (matching.length > 0) {
    return [{ cls: 'book.progress-source-unclaimed', detail: matching.join(',') }];
  }
  if (typeof book.currentPage === 'number' &&
      Number.isSafeInteger(book.currentPage) && book.currentPage > 0) {
    return [{
      cls: 'book.progress-source-null-baseline',
      detail: `page ${book.currentPage} has no establishing update`,
    }];
  }
  return [];
}
