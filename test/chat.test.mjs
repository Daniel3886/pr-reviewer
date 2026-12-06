import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAT_SCHEMA, CHAT_SYSTEM, formatThread, isBotThreadRoot, runChat } from '../src/chat.mjs';
import { parseAsk } from '../src/command.mjs';
import { decide } from '../src/gate.mjs';

const BOT = 'github-actions[bot]';
const ROOT = { id: 100, user: { login: BOT }, body: '🟠 **MAJOR · Bug: null check**\n\nx can be null\n\n<!-- prr -->', path: 'a.js', line: 3, diff_hunk: '@@ -1 +1 @@\n+x.y()', created_at: '2026-01-01T00:00:00Z' };
const REPLY = { id: 101, in_reply_to_id: 100, user: { login: 'dan' }, body: 'x is never null here, see init()', created_at: '2026-01-01T00:01:00Z' };
const OTHER = { id: 200, user: { login: 'dan' }, body: 'unrelated', created_at: '2026-01-01T00:00:30Z' };

function fakeGh() {
  const log = [];
  return {
    log,
    token: 'ghs_tok_123456789',
    getPull: async () => ({ title: 'T', body: 'desc', user: { login: 'dan' }, base: { ref: 'main', sha: 'b' }, head: { ref: 'f', sha: 'h', repo: { full_name: 'o/r' } } }),
    getFileAtRef: async () => null,
    listIssueComments: async () => [{ id: 9, user: { login: BOT }, body: '<!-- pr-reviewer:walkthrough -->\n### Summary\n\nAdds y.\n\n### Changes' }],
    getReviewComment: async (_r, id) => ({ 100: ROOT, 101: REPLY, 200: OTHER })[id],
    listReviewComments: async () => [REPLY, OTHER, ROOT],
    getPullDiff: async () => 'diff --git a/a.js b/a.js',
    replyToReviewComment: async (_r, n, id, body) => log.push(['reply', id, body]),
    comment: async (_r, n, body) => log.push(['comment', body]),
    updateComment: async (_r, id, body) => log.push(['update', id, body]),
    graphql: async (q, v) => {
      if (q.startsWith('mutation')) { log.push(['resolve', v.id]); return {}; }
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
        { id: 'T100', isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: 100, author: { login: 'github-actions' }, body: '<!-- prr -->' }] } },
      ] } } } };
    },
  };
}

test('parseAsk', () => {
  assert.deepEqual(parseAsk('/ask why is this async?'), { model: null, question: 'why is this async?' });
  assert.deepEqual(parseAsk('/ask model=opus explain\nthe cache'), { model: 'opus', question: 'explain\nthe cache' });
  assert.equal(parseAsk('/review'), null);
  assert.equal(parseAsk('/asking'), null);
});

test('isBotThreadRoot and formatThread', () => {
  assert.ok(isBotThreadRoot(ROOT, [BOT]));
  assert.ok(!isBotThreadRoot({ ...ROOT, user: { login: 'mallory' } }, [BOT]));
  assert.ok(!isBotThreadRoot({ ...ROOT, body: 'no marker' }, [BOT]));
  const t = formatThread([ROOT, REPLY], [BOT]);
  assert.match(t, /from="PR Reviewer \(you\)"/);
  assert.match(t, /from="@dan">\nx is never null/);
  assert.doesNotMatch(t, /<!-- prr/);
});

test('gate routes review-comment replies and /ask', async () => {
  const gh = fakeGh();
  const ev = (comment, headRepo = 'o/r') => ({
    action: 'created',
    comment: { author_association: 'OWNER', user: { login: 'dan', type: 'User' }, ...comment },
    pull_request: { number: 5, head: { repo: { full_name: headRepo } } },
  });
  const run = (e) => decide({ eventName: 'pull_request_review_comment', event: e, repo: 'o/r', gh, allowed: ['OWNER'], botLogins: [BOT] });
  assert.deepEqual(await run(ev({ id: 101, in_reply_to_id: 100, body: 'really?' })), { action: 'chat', pr: 5, reviewCommentId: 101, model: null });
  assert.equal((await run(ev({ id: 201, in_reply_to_id: 200, body: 'really?' }))).action, 'none');
  assert.equal((await run(ev({ id: 202, body: '/ask model=haiku what is this?' }))).model, 'haiku');
  assert.equal((await run(ev({ id: 203, body: 'nit' }))).action, 'none');
  assert.equal((await run(ev({ id: 101, in_reply_to_id: 100, body: 'x' }, 'fork/r'))).action, 'none');
  assert.equal((await run(ev({ id: 101, in_reply_to_id: 100, body: 'x', user: { login: 'b[bot]', type: 'Bot' } }))).action, 'none');

  const ic = await decide({
    eventName: 'issue_comment', repo: 'o/r', gh, allowed: ['OWNER'], botLogins: [BOT],
    event: { action: 'created', issue: { number: 5, pull_request: {} }, comment: { id: 7, body: '/ask why?', author_association: 'OWNER', user: { login: 'dan' } } },
  });
  assert.deepEqual(ic, { action: 'ask', pr: 5, commentId: 7, model: null, focus: 'why?', full: false });
});

test('thread reply goes to the thread root with the conversation in the prompt', async () => {
  const gh = fakeGh();
  let prompt;
  const model = async (args) => { prompt = args.prompt; return { output: { reply: 'You are right, init() sets it. Withdrawn. ghs_tok_123456789' }, usage: { turns: 3 } }; };
  await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  assert.match(prompt, /Review thread on `a.js` line 3/);
  assert.match(prompt, /x is never null here/);
  assert.doesNotMatch(prompt, /unrelated/);
  assert.match(prompt, /Your earlier summary of this PR\nAdds y\./);
  const [kind, id, body] = gh.log[0];
  assert.equal(kind, 'reply');
  assert.equal(id, 100);
  assert.match(body, /Withdrawn/);
  assert.match(body, /\[REDACTED\]/);
});

test('/ask posts a PR comment quoting the question', async () => {
  const gh = fakeGh();
  const model = async () => ({ output: { reply: 'Because of X.' }, usage: {} });
  await runChat({ gh, repo: 'o/r', number: 5, kind: 'ask', question: 'why async?', repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  assert.equal(gh.log[0][0], 'comment');
  assert.match(gh.log[0][1], /^> why async\?\n\nBecause of X\./);
});

test('chat resolves the thread when the bot withdraws the point', async () => {
  const gh = fakeGh();
  const model = async () => ({ output: { reply: 'Right, withdrawn.', resolve_thread: true }, usage: {} });
  const r = await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  assert.ok(r.resolvedThread);
  assert.deepEqual(gh.log.find((l) => l[0] === 'resolve'), ['resolve', 'T100']);

  const gh2 = fakeGh();
  await runChat({ gh: gh2, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: async () => ({ output: { reply: 'No, still a bug.', resolve_thread: false }, usage: {} }), modelName: 'haiku' });
  assert.ok(!gh2.log.some((l) => l[0] === 'resolve'));
});

test('chat prompt asks for short replies that lead with the verdict', () => {
  assert.match(CHAT_SYSTEM, /120 words or fewer/);
  assert.match(CHAT_SYSTEM, /Lead with the verdict/);
  assert.match(CHAT_SYSTEM, /code\s+snippet or a multi-step explanation/);
  assert.match(CHAT_SCHEMA.properties.reply.description, /120 words/);
});
