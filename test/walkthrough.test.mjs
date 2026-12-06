import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkedIssueNumbers } from '../src/review.mjs';
import { WALKTHROUGH_MARKER, embedState, emptyState, findWalkthrough, parseState, withStatus } from '../src/state.mjs';
import { cleanMermaid, inProgressBody, renderWalkthrough } from '../src/walkthrough.mjs';

const REVIEW = {
  summary: 'Adds rate limiting.',
  test_assessment: 'Covered by new tests.',
  walkthrough: {
    changes: [{ files: ['src/a.ts', 'src/b.ts'], summary: 'New limiter | middleware' }],
    sequence_diagram: '```mermaid\nsequenceDiagram\n  Client->>API: request\n```',
    effort: 3,
    effort_reason: 'Touches request path, ~20 min.',
    linked_issues: [{ number: 12, status: 'partial', note: 'Only GET routes.' }],
    suggested_labels: ['enhancement'],
  },
};

test('state round-trips through the comment body', () => {
  const state = { ...emptyState(), reviewedSha: 'abc', findings: [{ id: 'f1', title: 'x --> y' }] };
  const body = embedState('hello', state);
  assert.deepEqual(parseState(body), state);
  assert.deepEqual(parseState(embedState(body, { ...state, runs: 2 })).runs, 2);
  assert.equal(body.match(/pr-reviewer-state/g).length, 1);
  assert.deepEqual(parseState('no state'), emptyState());
  assert.deepEqual(parseState('<!-- pr-reviewer-state:!!! -->'), emptyState());
});

test('renderWalkthrough has all sections and embeds state', () => {
  const body = renderWalkthrough({
    review: REVIEW,
    findings: [{ severity: 'major', category: 'bug' }],
    modelLabel: 'opus', modelId: 'claude-opus-5-5', backend: 'claude', usage: { turns: 4, costUsd: 0.2 },
    headSha: 'abcdef123', checks: null, guidelines: [{ path: 'AGENTS.md' }], ignored: [], options: { sequence_diagram: true },
    state: { ...emptyState(), reviewedSha: 'abcdef123' },
  });
  assert.ok(body.startsWith(WALKTHROUGH_MARKER));
  assert.match(body, /> Reviewed `abcdef1` with `opus`/);
  assert.match(body, /\| `src\/a.ts`<br>`src\/b.ts` \| New limiter \\\| middleware \|/);
  assert.match(body, /```mermaid\nsequenceDiagram\n  Client->>API: request\n```/);
  assert.match(body, /3\/5 \(moderate\)/);
  assert.match(body, /\| #12 \| partial \| Only GET routes. \|/);
  assert.match(body, /1 major · Bug/);
  assert.match(body, /Suggested labels: `enhancement`/);
  assert.equal(parseState(body).reviewedSha, 'abcdef123');
});

test('renderWalkthrough respects disabled sections', () => {
  const body = renderWalkthrough({
    review: REVIEW, findings: [], modelLabel: 'x', modelId: 'x', backend: 'openrouter', headSha: 'abcdef1',
    options: { sequence_diagram: false, effort: false }, state: emptyState(),
  });
  assert.doesNotMatch(body, /mermaid/);
  assert.doesNotMatch(body, /review effort/);
  assert.match(body, /Findings this run:\*\* none/);
});

test('cleanMermaid only accepts sequence diagrams', () => {
  assert.equal(cleanMermaid('graph TD; A-->B'), '');
  assert.equal(cleanMermaid(''), '');
  assert.equal(cleanMermaid('sequenceDiagram\nA->>B: hi'), 'sequenceDiagram\nA->>B: hi');
});

test('withStatus swaps only the status block', () => {
  const body = inProgressBody({ sha: 'abcdef123', model: 'opus' });
  const next = withStatus(body, '> done');
  assert.match(next, /> done/);
  assert.doesNotMatch(next, /in progress/);
  assert.match(next, /walkthrough will appear/);
});

test('findWalkthrough trusts only bot-authored comments', async () => {
  const fake = (comments) => ({ listIssueComments: async () => comments });
  const good = { id: 2, user: { login: 'github-actions[bot]' }, body: embedState(WALKTHROUGH_MARKER, { ...emptyState(), reviewedSha: 'good' }) };
  const forged = { id: 3, user: { login: 'mallory' }, body: embedState(WALKTHROUGH_MARKER, { ...emptyState(), reviewedSha: 'evil' }) };
  const r = await findWalkthrough(fake([good, forged]), 'o/r', 1, ['github-actions[bot]']);
  assert.equal(r.comment.id, 2);
  assert.equal(r.state.reviewedSha, 'good');
  const none = await findWalkthrough(fake([forged]), 'o/r', 1, ['github-actions[bot]']);
  assert.equal(none.comment, null);
});

test('linkedIssueNumbers', () => {
  assert.deepEqual(linkedIssueNumbers('Fixes #12, see #7 and https://github.com/o/r/issues/30. Not a#5 or &#39;', 'o/r', 7), [12, 30]);
  assert.deepEqual(linkedIssueNumbers('', 'o/r', 1), []);
});

test('renderWalkthrough leaves out the sequence diagram by default', () => {
  const body = renderWalkthrough({
    review: REVIEW, findings: [], modelLabel: 'sonnet', modelId: 'claude-sonnet-5-5', backend: 'claude',
    headSha: 'abcdef123', checks: null, guidelines: [], ignored: [], options: {}, state: emptyState(),
  });
  assert.doesNotMatch(body, /Sequence diagram|mermaid/);
});
