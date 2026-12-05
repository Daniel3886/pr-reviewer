import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentBody } from '../src/format.mjs';
import { CATEGORIES, REVIEW_SCHEMA, SYSTEM_PROMPT } from '../src/prompt.mjs';

test('concurrency and data integrity pass is in the prompt and schema', () => {
  for (const s of ['Concurrency and data integrity', 'lost updates', 'after-commit listeners running out of commit order', 'dirty checking that skips an UPDATE', 'baseline-on-migrate', 'Silent data\n     loss in a migration is at least major', 'request A reads X', 'always gets its own finding (category data)']) {
    assert.ok(SYSTEM_PROMPT.includes(s), s);
  }
  assert.ok(CATEGORIES.includes('concurrency') && CATEGORIES.includes('data'));
  assert.deepEqual(REVIEW_SCHEMA.properties.findings.items.properties.category.enum, CATEGORIES);
  assert.match(commentBody({ severity: 'major', category: 'data', title: 'V2 deletes rows', body: 'b' }), /MAJOR · Data integrity: V2 deletes rows/);
  assert.match(commentBody({ severity: 'minor', category: 'concurrency', title: 'race', body: 'b' }), /MINOR · Concurrency: race/);
});
