import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runReview } from '../src/review.mjs';
import { WALKTHROUGH_MARKER, embedState, emptyState, parseState } from '../src/state.mjs';

const BOT = 'github-actions[bot]';
const FULL_DIFF = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,2 +1,4 @@
 one
+two
+three
 four
`;
const INC_DIFF = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,3 +1,4 @@
 one
 two
+three
 four
`;

const REVIEW = {
  summary: 'Adds lines.',
  test_assessment: 'None.',
  walkthrough: { changes: [{ files: ['a.js'], summary: 'more lines' }], sequence_diagram: '', effort: 1, effort_reason: 'tiny', linked_issues: [], suggested_labels: ['bug', 'not-a-label'] },
  findings: [
    { path: 'a.js', line: 3, severity: 'major', category: 'bug', title: 'new commit issue', body: 'b' },
    { path: 'a.js', line: 2, severity: 'minor', category: 'bug', title: 'old line issue', body: 'b' },
  ],
};

function fakeGh(state) {
  const log = [];
  const wt = state ? { id: 9, user: { login: BOT }, body: embedState(`${WALKTHROUGH_MARKER}\n<!-- status:start -->\nold\n<!-- status:end -->\nold body`, state) } : null;
  return {
    log,
    token: 'ghs_secret_token_value',
    getPull: async () => ({ title: 'T', body: '', user: { login: 'dan' }, base: { ref: 'main', sha: 'base' }, head: { ref: 'f', sha: 'head1234567', repo: { full_name: 'o/r' } } }),
    getFileAtRef: async () => null,
    getTree: async () => ({ truncated: false, tree: [] }),
    listLabels: async () => [{ name: 'bug' }],
    getIssue: async () => null,
    listIssueComments: async () => (wt ? [wt] : []),
    comment: async (_r, _n, body) => { log.push(['comment', body]); return { id: 11, body }; },
    updateComment: async (_r, id, body) => { log.push(['update', id, body]); return { id, body }; },
    getPullDiff: async () => FULL_DIFF,
    compare: async () => ({ status: 'ahead', ahead_by: 2 }),
    compareDiff: async () => INC_DIFF,
    createReview: async (_r, _n, review) => { log.push(['review', review]); return { id: 1 }; },
    listReviewCommentsForReview: async () => (log.find((l) => l[0] === 'review')?.[1].comments || []).map((c, i) => ({ id: 500 + i, body: c.body })),
    graphql: async (q, v) => {
      if (q.startsWith('mutation')) { log.push(['resolve', v.id]); return {}; }
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
        { id: 'T-old', isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: 400, author: { login: 'github-actions' }, body: '<!-- prr:fold0000 -->' }] } },
      ] } } } };
    },
    replyToReviewComment: async (_r, _n, id, body) => log.push(['reply', id, body]),
  };
}

const model = async ({ prompt }) => { model.prompt = prompt; return { output: structuredClone(REVIEW), usage: { turns: 2 } }; };
const base = { repo: 'o/r', number: 5, repoDir: '/tmp', env: {}, botLogins: [BOT], modelRunner: model };

test('first review: whole PR, walkthrough created then finalized', async () => {
  const gh = fakeGh(null);
  const r = await runReview({ ...base, gh, post: true, modelName: 'haiku' });
  assert.equal(gh.log[0][0], 'comment');
  assert.match(gh.log[0][1], /in progress/);
  const review = gh.log.find((l) => l[0] === 'review')[1];
  assert.equal(review.comments.length, 2);
  const final = gh.log.at(-1);
  assert.equal(final[0], 'update');
  assert.match(final[2], /> Reviewed `head123` with `haiku`/);
  assert.match(final[2], /Suggested labels: `bug`/);
  assert.doesNotMatch(final[2], /not-a-label/);
  assert.equal(parseState(final[2]).reviewedSha, 'head1234567');
  assert.doesNotMatch(model.prompt, /Incremental review/);
  assert.equal(r.inlineCount, 2);
});

test('follow-up review: only new commits, findings on old lines dropped', async () => {
  const gh = fakeGh({ ...emptyState(), reviewedSha: 'prev123456', runs: 1 });
  await runReview({ ...base, gh, post: true, modelName: 'haiku' });
  assert.match(model.prompt, /Incremental review/);
  const review = gh.log.find((l) => l[0] === 'review')[1];
  assert.deepEqual(review.comments.map((c) => c.line), [3]);
  const final = gh.log.at(-1)[2];
  assert.match(final, /Reviewed `prev123..head123` \(2 new commits\)/);
  assert.equal(parseState(final).runs, 2);
});

test('full review ignores previous state', async () => {
  const gh = fakeGh({ ...emptyState(), reviewedSha: 'prev123456' });
  await runReview({ ...base, gh, post: true, modelName: 'haiku', full: true });
  assert.equal(gh.log.find((l) => l[0] === 'review')[1].comments.length, 2);
});

test('same commit is not reviewed twice', async () => {
  const gh = fakeGh({ ...emptyState(), reviewedSha: 'head1234567' });
  const r = await runReview({ ...base, gh, post: true, modelName: 'haiku' });
  assert.ok(r.skipped);
  assert.ok(!gh.log.some((l) => l[0] === 'review'));
  assert.match(gh.log.at(-1)[2], /already reviewed/);
});

test('model failure is shown in the walkthrough', async () => {
  const gh = fakeGh(null);
  await assert.rejects(runReview({ ...base, gh, post: true, modelName: 'haiku', modelRunner: async () => { throw new Error('boom'); } }), /boom/);
  assert.match(gh.log.at(-1)[2], /> Review of `head123` failed: boom/);
});

test('follow-up review: repeats skipped, fixed findings resolved, comment ids stored', async () => {
  const state = {
    ...emptyState(), reviewedSha: 'prev123456', runs: 1,
    findings: [
      { id: 'fold0000', path: 'a.js', line: 3, title: 'new commit issue', severity: 'major', category: 'bug', status: 'open', commentId: 400 },
      { id: 'fold1111', path: 'a.js', line: 1, title: 'something else', severity: 'minor', category: 'bug', status: 'open', commentId: null },
    ],
  };
  const gh = fakeGh(state);
  const m = async (args) => {
    m.prompt = args.prompt;
    return { output: { ...structuredClone(REVIEW), resolved_findings: [{ id: 'fold1111', reason: 'removed' }, { id: 'unknown', reason: 'x' }] }, usage: {} };
  };
  const r = await runReview({ ...base, gh, post: true, modelName: 'haiku', modelRunner: m });
  assert.match(m.prompt, /`fold0000` major · `a.js:3` · new commit issue/);
  assert.equal(r.duplicates.length, 1);
  assert.ok(!gh.log.some((l) => l[0] === 'review'));
  const s2 = parseState(gh.log.at(-1)[2]);
  assert.equal(s2.findings.find((f) => f.id === 'fold1111').status, 'resolved');
  assert.equal(s2.findings.find((f) => f.id === 'fold0000').status, 'open');
  assert.match(gh.log.at(-1)[2], /Open across all runs:\*\* 1 .*· 1 resolved/);
  assert.match(gh.log.at(-1)[2], /1 repeat\(s\) of still-open findings skipped/);
});

test('first review stores findings with their comment ids', async () => {
  const gh = fakeGh(null);
  const r = await runReview({ ...base, gh, post: true, modelName: 'haiku' });
  const stored = r.state.findings;
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map((f) => f.commentId).sort(), [500, 501]);
  assert.ok(stored.every((f) => /^f[0-9a-f]{8}$/.test(f.id) && f.status === 'open'));
});
