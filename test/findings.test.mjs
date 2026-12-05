import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dedupe, findingId, isDuplicate, loadThreads, resolveAllThreads, resolveFindings, storeFindings, syncResolvedByHumans, titleSimilarity } from '../src/findings.mjs';
import { emptyState } from '../src/state.mjs';

const BOT = 'github-actions[bot]';

test('findingId is stable and title-normalised', () => {
  const a = findingId({ path: 'a.js', title: 'Null `x` deref' }, 'sha');
  assert.equal(a, findingId({ path: 'a.js', title: 'null x  deref' }, 'sha'));
  assert.notEqual(a, findingId({ path: 'b.js', title: 'Null x deref' }, 'sha'));
  assert.match(a, /^f[0-9a-f]{8}$/);
});

test('duplicate detection', () => {
  assert.ok(titleSimilarity('Null pointer when user missing', 'User missing causes null pointer') > 0.5);
  const old = { path: 'a.js', line: 10, title: 'Missing null check on user' };
  assert.ok(isDuplicate({ path: 'a.js', line: 12, title: 'missing null check for user object' }, old));
  assert.ok(!isDuplicate({ path: 'a.js', line: 40, title: 'SQL injection in query builder' }, old));
  assert.ok(!isDuplicate({ path: 'b.js', line: 10, title: 'Missing null check on user' }, old));
  const { fresh, duplicates } = dedupe(
    [{ path: 'a.js', line: 11, title: 'Missing null check on user' }, { path: 'a.js', line: 50, title: 'Leaks file handle' }, { path: 'a.js', line: 51, title: 'Leaks the file handle' }],
    [old],
  );
  assert.deepEqual(fresh.map((f) => f.line), [50]);
  assert.equal(duplicates.length, 2);
});

function fakeGh(threads) {
  const log = [];
  return {
    log,
    graphql: async (q, v) => {
      if (q.startsWith('mutation')) { log.push(['resolve', v.id]); return {}; }
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads } } } };
    },
    replyToReviewComment: async (_r, _n, id, body) => log.push(['reply', id, body]),
  };
}
const thread = (id, rootId, { resolved = false, author = 'github-actions', marker = true } = {}) => ({
  id, isResolved: resolved, isOutdated: false, comments: { nodes: [{ databaseId: rootId, author: { login: author }, body: marker ? 'x <!-- prr:f1 -->' : 'x' }] },
});

test('threads: human resolution syncs, bot resolution replies and resolves', async () => {
  const gh = fakeGh([thread('T1', 101, { resolved: true }), thread('T2', 102)]);
  const threads = await loadThreads(gh, 'o/r', 5);
  const state = storeFindings(emptyState(), [
    { id: 'f1', path: 'a', line: 1, title: 'one', severity: 'major', category: 'bug', commentId: 101 },
    { id: 'f2', path: 'a', line: 2, title: 'two', severity: 'minor', category: 'bug', commentId: 102 },
    { id: 'f3', path: 'a', line: 3, title: 'three', severity: 'minor', category: 'bug' },
  ], 'sha0');
  assert.equal(syncResolvedByHumans(state, threads), 1);
  assert.equal(state.findings[0].resolvedBy, 'human');

  const done = await resolveFindings({ gh, repo: 'o/r', number: 5, state, threads, sha: 'abcdef123', resolutions: [{ id: 'f2', reason: 'null check added' }, { id: 'f1', reason: 'x' }, { id: 'nope' }] });
  assert.deepEqual(done.map((f) => f.id), ['f2']);
  assert.deepEqual(gh.log, [['reply', 102, '✅ Addressed in `abcdef1`: null check added'], ['resolve', 'T2']]);
  assert.equal(state.findings.find((f) => f.id === 'f3').status, 'open');
});

test('/review resolve closes only open bot threads', async () => {
  const gh = fakeGh([thread('T1', 1), thread('T2', 2, { resolved: true }), thread('T3', 3, { author: 'dan' }), thread('T4', 4, { marker: false })]);
  const state = storeFindings(emptyState(), [{ id: 'f1', path: 'a', line: 1, title: 't', severity: 'nit', category: 'bug' }], 's');
  const n = await resolveAllThreads({ gh, repo: 'o/r', number: 5, state, botLogins: [BOT] });
  assert.equal(n, 1);
  assert.deepEqual(gh.log, [['resolve', 'T1']]);
  assert.equal(state.findings[0].status, 'resolved');
});
