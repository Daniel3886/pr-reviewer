import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, handleControl } from '../src/gate.mjs';
import { WALKTHROUGH_MARKER, embedState, emptyState, parseState } from '../src/state.mjs';
import { buildUserPrompt } from '../src/prompt.mjs';

const BOT = 'github-actions[bot]';
const allowed = ['OWNER', 'MEMBER', 'COLLABORATOR'];

function fakeGh({ config = null, state = null } = {}) {
  const comments = state ? [{ id: 9, user: { login: BOT }, body: embedState(`${WALKTHROUGH_MARKER}\n<!-- status:start -->\nx\n<!-- status:end -->`, state) }] : [];
  const calls = [];
  return {
    calls,
    comments,
    getFileAtRef: async () => (config ? JSON.stringify(config) : null),
    listIssueComments: async () => comments,
    updateComment: async (_r, id, body) => { calls.push(['update', id, body]); return { id, body }; },
    comment: async (_r, n, body) => { calls.push(['comment', n, body]); return { id: 10, body }; },
    react: async (_r, id, c) => calls.push(['react', id, c]),
  };
}

const prEvent = (over = {}, action = 'synchronize') => ({
  action,
  pull_request: {
    number: 5, draft: false, title: 'Add thing', author_association: 'OWNER', user: { login: 'dan' },
    head: { sha: 'new', repo: { full_name: 'o/r' } }, base: { sha: 'base', ref: 'main' }, ...over,
  },
});

const run = (eventName, event, gh = fakeGh()) => decide({ eventName, event, repo: 'o/r', gh, allowed, botLogins: [BOT] });

test('issue_comment commands', async () => {
  const ev = (body, assoc = 'OWNER', extra = {}) => ({ action: 'created', issue: { number: 3, pull_request: {} }, comment: { id: 77, body, author_association: assoc, user: { login: 'dan', type: 'User' }, ...extra } });
  assert.deepEqual(await run('issue_comment', ev('/review full model=opus auth')), { action: 'review', pr: 3, commentId: 77, model: 'opus', focus: 'auth', full: true });
  assert.equal((await run('issue_comment', ev('/review pause'))).action, 'pause');
  assert.equal((await run('issue_comment', ev('/review', 'NONE'))).action, 'none');
  assert.equal((await run('issue_comment', ev('nice work'))).action, 'none');
  assert.equal((await run('issue_comment', ev('/review', 'OWNER', { user: { login: 'x[bot]', type: 'Bot' } }))).action, 'none');
  assert.equal((await run('issue_comment', { action: 'created', issue: { number: 3 }, comment: { body: '/review' } })).action, 'none');
});

test('pull_request auto review rules', async () => {
  assert.deepEqual(await run('pull_request', prEvent()), { action: 'review', pr: 5, auto: true });
  assert.equal((await run('pull_request', prEvent({ draft: true }))).action, 'none');
  assert.equal((await run('pull_request', prEvent({ draft: true }), fakeGh({ config: { auto_review: { drafts: true } } }))).action, 'review');
  assert.equal((await run('pull_request', prEvent({}, 'closed'))).action, 'none');
  assert.equal((await run('pull_request', prEvent({ head: { sha: 'new', repo: { full_name: 'fork/r' } } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent({ title: 'WIP [skip review]' }))).action, 'none');
  assert.equal((await run('pull_request', prEvent({ user: { login: 'dependabot[bot]' } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent(), fakeGh({ config: { auto_review: { enabled: false } } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent(), fakeGh({ config: { auto_review: { base_branches: ['release/*'] } } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent(), fakeGh({ state: { ...emptyState(), paused: true } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent(), fakeGh({ state: { ...emptyState(), reviewedSha: 'new' } }))).action, 'none');
  assert.equal((await run('pull_request', prEvent(), fakeGh({ state: { ...emptyState(), reviewedSha: 'old' } }))).action, 'review');
});

test('pause and resume flip state in the walkthrough', async () => {
  const gh = fakeGh({ state: { ...emptyState(), reviewedSha: 'abc' } });
  await handleControl({ action: 'pause', gh, repo: 'o/r', number: 5, commentId: 1, botLogins: [BOT] });
  const [, id, body] = gh.calls.find((c) => c[0] === 'update');
  assert.equal(id, 9);
  assert.equal(parseState(body).paused, true);
  assert.equal(parseState(body).reviewedSha, 'abc');
  assert.match(body, /paused/);
  assert.deepEqual(gh.calls.at(-1), ['react', 1, '+1']);

  const fresh = fakeGh();
  await handleControl({ action: 'pause', gh: fresh, repo: 'o/r', number: 5, botLogins: [BOT] });
  const [kind, , created] = fresh.calls[0];
  assert.equal(kind, 'comment');
  assert.equal(parseState(created).paused, true);

  const help = fakeGh();
  await handleControl({ action: 'help', gh: help, repo: 'o/r', number: 5, botLogins: [BOT] });
  assert.match(help.calls[0][2], /\/review pause/);
});

test('incremental section in the prompt', () => {
  const p = buildUserPrompt({
    pr: { number: 1, title: 't', base: 'main', head: 'x', author: 'a' }, ignored: [], diffText: 'full',
    incremental: { from: 'aaaaaaaaa', to: 'bbbbbbbbb', commits: 2, diffText: '+new line' },
  });
  assert.match(p, /covered the PR up to `aaaaaaa`/);
  assert.match(p, /2 commit\(s\)/);
  assert.match(p, /### Incremental diff\n```diff\n\+new line/);
});
