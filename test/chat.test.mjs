import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAT_SCHEMA, CHAT_SYSTEM, formatThread, isBotThreadRoot, runChat } from '../src/chat.mjs';
import { parseAsk } from '../src/command.mjs';
import { decide } from '../src/gate.mjs';
import { embedState, parseState } from '../src/state.mjs';
import { openBlock, refreshOpenBlock } from '../src/walkthrough.mjs';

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

test('chat hands a thread it cannot resolve to the threads job', async () => {
  const gh = fakeGh();
  const graphql = gh.graphql;
  gh.graphql = async (q, v) => {
    if (q.startsWith('mutation')) throw new Error('Resource not accessible by integration');
    return graphql(q, v);
  };
  const model = async () => ({ output: { reply: 'Right, withdrawn.', resolve_thread: true }, usage: {} });
  const r = await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  assert.deepEqual(r.pendingThreads, ['T100']);
});

test('chat prompt asks for short replies that lead with the verdict', () => {
  assert.match(CHAT_SYSTEM, /120 words or fewer/);
  assert.match(CHAT_SYSTEM, /Lead with the verdict/);
  assert.match(CHAT_SYSTEM, /code\s+snippet or a multi-step explanation/);
  assert.match(CHAT_SCHEMA.properties.reply.description, /120 words/);
});

// A walkthrough that already tracks the thread's own finding, and a PR diff with line 3 and 7 in a.js.
const DIFF = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -0,0 +1,8 @@\n+one\n+two\n+x.y()\n+four\n+five\n+six\n+cache()\n+eight\n';
function trackingGh({ existing = [] } = {}) {
  const gh = fakeGh();
  const state = { version: 1, reviewedSha: 'h', runs: 1, paused: false, findings: [
    { id: 'f00000001', path: 'a.js', line: 3, title: 'null check', severity: 'major', category: 'bug', status: 'open', commentId: 100, sha: 'h' },
    ...existing,
  ] };
  const wtBody = embedState('<!-- pr-reviewer:walkthrough -->\n### Summary\n\nAdds y.\n\n**Findings this run:** 🟠 1 major\n' + openBlock(state).join('\n'), state);
  gh.listIssueComments = async () => [{ id: 9, user: { login: BOT }, body: wtBody }];
  gh.getPullDiff = async () => DIFF;
  const root = { ...ROOT, body: ROOT.body.replace('<!-- prr -->', '<!-- prr:f00000001 -->'), html_url: 'https://x/c/100' };
  gh.getReviewComment = async (_r, id) => ({ 100: root, 101: REPLY })[id];
  gh.createReview = async (_r, n, req) => { gh.log.push(['review', req]); return { id: 77, html_url: 'https://x/review/77' }; };
  gh.listReviewCommentsForReview = async () => (gh.log.find((l) => l[0] === 'review')?.[1].comments || [])
    .map((c, i) => ({ id: 500 + i, body: c.body, html_url: `https://x/c/${500 + i}` }));
  return gh;
}
const NEW = { path: 'a.js', line: 7, severity: 'major', category: 'security', title: 'Cache restored from untrusted branch', body: 'Drop the cache.' };

test('a new problem raised in a reply gets its own thread, the tracked line and a walkthrough update', async () => {
  const gh = trackingGh();
  const model = async () => ({ output: { reply: 'Fixed. One more: the cache on line 7.', resolve_thread: true, new_findings: [NEW] }, usage: {} });
  const r = await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });

  assert.equal(r.tracked.length, 1);
  const review = gh.log.find((l) => l[0] === 'review')[1];
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].line, 7);
  assert.match(review.comments[0].body, /Cache restored from untrusted branch/);
  assert.match(review.comments[0].body, /<!-- prr:f[0-9a-f]{8} -->/);
  assert.match(review.comments[0].body, /Raised while answering \[this discussion\]\(https:\/\/x\/c\/100\)/);

  const reply = gh.log.find((l) => l[0] === 'reply')[2];
  assert.match(reply, /\*\*Tracked 1 new finding:\*\* \[🟠 `f[0-9a-f]{8}` Cache restored from untrusted branch \(line 7\)\]\(https:\/\/x\/c\/500\)\n\n<sub>/);

  const update = gh.log.filter((l) => l[0] === 'update').at(-1)[2];
  const saved = parseState(update);
  const added = saved.findings.find((f) => f.source === 'chat');
  assert.equal(added.status, 'open');
  assert.equal(added.commentId, 500);
  assert.equal(saved.findings.find((f) => f.id === 'f00000001').status, 'resolved');
  assert.match(update, /\*\*Open across all runs:\*\* 1 \(🟠 1\) · ✅ 1 resolved/);
  assert.match(update, /Raised in discussion: 1 \(1 open\)/);
  assert.match(update, /- 🟠 \*\*Security: Cache restored from untrusted branch\*\* — `a.js:7` · \[thread\]\(https:\/\/x\/c\/500\)/);
  assert.equal(update.match(/<!-- open:start -->/g).length, 1);
});

test('chat drops new findings that repeat an open one, caps them at 3, and posts nothing in dry runs', async () => {
  const gh = trackingGh({ existing: [{ id: 'f00000002', path: 'a.js', line: 7, title: 'Cache restored from untrusted branch', severity: 'major', category: 'security', status: 'open', sha: 'h' }] });
  const many = [NEW, ...[1, 2, 4, 5].map((l) => ({ ...NEW, line: l, path: `b${l}.js`, title: `Problem number ${l} in a different place` }))];
  const model = async () => ({ output: { reply: 'Still a bug.', new_findings: many }, usage: {} });
  const r = await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  // The cap applies first (3 of 5), then the repeat of the open cache finding is dropped.
  assert.equal(r.tracked.length, 2);
  assert.ok(r.tracked.every((f) => f.path !== 'a.js'));

  const dry = trackingGh();
  const r2 = await runChat({ gh: dry, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: false, modelRunner: async () => ({ output: { reply: 'x', new_findings: [NEW] }, usage: {} }), modelName: 'haiku' });
  assert.deepEqual(r2.tracked, []);
  assert.equal(dry.log.length, 0);
});

test('/ask answers track new findings too, and the prompt lists the open ones', async () => {
  const gh = trackingGh();
  let prompt;
  const model = async (a) => { prompt = a.prompt; return { output: { reply: 'Because of X. Also the cache.', new_findings: [NEW] }, usage: {} }; };
  const r = await runChat({ gh, repo: 'o/r', number: 5, kind: 'ask', question: 'why?', repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  assert.match(prompt, /Findings already open[^\n]*\n- `f00000001` major · `a.js:3` null check/);
  assert.equal(r.tracked.length, 1);
  assert.match(gh.log.find((l) => l[0] === 'comment')[1], /Tracked 1 new finding/);
  assert.match(gh.log.find((l) => l[0] === 'review')[1].comments[0].body, /a `\/ask` question/);
  assert.ok(CHAT_SCHEMA.properties.new_findings);
});

test('refreshOpenBlock upgrades a walkthrough written before the markers existed', () => {
  const state = { findings: [{ id: 'f1', path: 'a', line: 1, title: 't', severity: 'minor', category: 'bug', status: 'open', source: 'chat' }] };
  const old = 'x\n**Findings this run:** none ✅\n**Open across all runs:** 0 · ✅ 0 resolved\ny';
  const out = refreshOpenBlock(old, state);
  assert.doesNotMatch(out, /Open across all runs:\*\* 0/);
  assert.match(out, /<!-- open:start -->\n\*\*Open across all runs:\*\* 1 \(🟡 1\)/);
  assert.equal(refreshOpenBlock(out, state), out);
});

test('chat folds its findings into a walkthrough a review rewrote meanwhile, and keeps $ in titles', async () => {
  const gh = trackingGh();
  const first = gh.listIssueComments;
  let calls = 0;
  // The review finishes while the model is answering: the second read sees a newer state with a finding chat never saw.
  gh.listIssueComments = async () => {
    calls++;
    const [c] = await first();
    if (calls === 1) return [c];
    const s = parseState(c.body);
    s.reviewedSha = 'h2';
    s.findings.push({ id: 'f0000000a', path: 'z.js', line: 1, title: 'from the review', severity: 'minor', category: 'bug', status: 'open', sha: 'h2' });
    return [{ ...c, body: embedState(c.body.replace('Adds y.', 'Adds y and z.'), s) }];
  };
  const model = async () => ({ output: { reply: 'Yes.', new_findings: [{ ...NEW, title: 'Total shows $1 and $&' }] }, usage: {} });
  await runChat({ gh, repo: 'o/r', number: 5, kind: 'thread', reviewCommentId: 101, repoDir: '/tmp', env: {}, botLogins: [BOT], post: true, modelRunner: model, modelName: 'haiku' });
  const update = gh.log.filter((l) => l[0] === 'update').at(-1)[2];
  const saved = parseState(update);
  assert.equal(saved.reviewedSha, 'h2');
  assert.ok(saved.findings.some((f) => f.id === 'f0000000a'));
  assert.ok(saved.findings.some((f) => f.source === 'chat'));
  assert.match(update, /Adds y and z\./);
  assert.match(update, /\*\*Open across all runs:\*\* 3/);
  assert.match(gh.log.find((l) => l[0] === 'reply')[2], /Total shows \$1 and \$& \(line 7\)/);
});
