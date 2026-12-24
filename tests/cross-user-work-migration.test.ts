import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  deterministicCatalogId,
  deterministicExternalIndexId,
  deterministicSharedWorkOwnerId,
  deterministicTitleIndexId,
} from '../cross-user-work-migration.ts';

// Four of these ids are minted on both sides of the wire: the backend
// (functions/src/catalog.ts, catalogProjection.ts) and db-audit.ts each
// hash the same inputs. The fixture is the contract between the two
// hand-written copies; the functions-side suite asserts the same rows.
type CatalogIdCase = {
  kind: string;
  input: Record<string, string>;
  expectedId: string;
};

const catalogIdCases: CatalogIdCase[] = JSON.parse(
  readFileSync(new URL('../test-fixtures/catalog-ids.json', import.meta.url), 'utf8'),
);

test('deterministic catalog ids match the shared fixture', () => {
  assert.equal(catalogIdCases.length > 0, true);
  const kinds = new Set<string>();
  for (const { kind, input, expectedId } of catalogIdCases) {
    kinds.add(kind);
    const actual =
      kind === 'catalog-author' ? deterministicCatalogId('author', input.nameKey)
      : kind === 'work-title-index' ? deterministicTitleIndexId(input.workId, input.titleKey)
      : kind === 'shared-work-owner' ? deterministicSharedWorkOwnerId(input.workId, input.uid)
      : kind === 'external-id-index' ? deterministicExternalIndexId(input.provider, input.externalId)
      : kind === 'migration-work' ? deterministicCatalogId('work', input.identityKey)
      : kind === 'migration-edition'
        ? deterministicCatalogId('edition', `${input.workId}\0${input.isbn13}`)
        : null;
    assert.equal(actual, expectedId, `${kind} ${JSON.stringify(input)}`);
  }
  assert.deepEqual([...kinds].sort(), [
    'catalog-author', 'external-id-index', 'migration-edition', 'migration-work',
    'shared-work-owner', 'work-title-index',
  ]);
});
