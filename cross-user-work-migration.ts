import { createHash } from 'node:crypto';

// Deterministic catalog document IDs shared between db-audit.ts and
// test-fixtures/catalog-ids.json (which pins parity with functions/src/catalog.ts
// and functions/src/catalogProjection.ts).
export const deterministicCatalogId = (
  prefix: 'author' | 'work' | 'edition' | 'title',
  key: string,
): string => {
  const digest = createHash('sha256').update(`${prefix}\0${key}`).digest('hex').slice(0, 24);
  return `${prefix}_${digest}`;
};

export const deterministicTitleIndexId = (workId: string, titleKey: string): string =>
  createHash('sha256').update(`${workId}\0${titleKey}`).digest('hex');

export const deterministicSharedWorkOwnerId = (workId: string, uid: string): string =>
  createHash('sha256').update(`${workId}\0${uid}`).digest('hex');

export const deterministicExternalIndexId = (provider: string, externalId: string): string =>
  createHash('sha256').update(`${provider}\0${externalId}`).digest('hex');
