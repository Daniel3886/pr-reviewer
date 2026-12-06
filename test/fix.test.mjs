import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseFix } from '../src/command.mjs';
import { parseFixIds, runFix } from '../src/fix.mjs';
import { decide } from '../src/gate.mjs';
import { WALKTHROUGH_MARKER, embedState, emptyState, parseState } from '../src/state.mjs';

const BOT = 'github-actions[bot]';
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

function setupRepo() {
  const root = mkdtempSync(join(tmpdir(), 'prr-fix-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  mkdirSync(join(work, '.github/workflows'), { recursive: true });
  writeFileSync(join(work, 'calc.js'), 'export const div = (a, b) => a / b;\n');
  writeFileSync(join(work, '.github/workflows/ci.yml'), 'on: push\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'init');
  sh(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
  return { origin, work, head: sh(work, 'rev-parse', 'HEAD') };
}

function fakeGh(head, { headRepo = 'o/r', findings } = {}) {
  const log = [];
  const state = { ...emptyState(), findings: findings ?? [
    { id: 'faaaaaaaa', path: 'calc.js', line: 1, title: 'Division by zero', severity: 'major', category: 'bug', status: 'open', commentId: 300 },
    { id: 'fbbbbbbbb', path: 'calc.js', line: 1, title: 'Name is unclear', severity: 'nit', category: 'maintainability', status: 'open', commentId: null },
  ] };
  return {
    log,
    token: 'ghs_token_abcdefgh',
    getPull: async () => ({ title: 'T', body: '', user: { login: 'dan' }, base: { ref: 'main', sha: 'b' }, head: { ref: 'feature', sha: head, repo: { full_name: headRepo } } }),
    getFileAtRef: async () => null,
    listIssueComments: async () => [{ id: 9, user: { login: BOT }, body: embedState(WALKTHROUGH_MARKER, state) }],
    listReviewComments: async () => [{ id: 300, body: '**MAJOR · Bug: Division by zero**\n\n`div(1, 0)` returns Infinity.\n\n<!-- prr:faaaaaaaa -->' }],
    comment: async (_r, _n, body) => log.push(['comment', body]),
    updateComment: async (_r, id, body) => log.push(['update', id, body]),
    replyToReviewComment: async (_r, _n, id, body) => log.push(['reply', id, body]),
    graphql: async (q, v) => {
      if (q.startsWith('mutation')) { log.push(['resolve', v.id]); return {}; }
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
        { id: 'T300', isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: 300, author: { login: 'github-actions' }, body: '<!-- prr:faaaaaaaa -->' }] } },
      ] } } } };
    },
  };
}

// A "model" that edits like Claude would, and also misbehaves.
const editingModel = async ({ repoDir, prompt, write }) => {
  assert.ok(write);
  assert.match(prompt, /`div\(1, 0\)` returns Infinity/);
  assert.ok(!existsSync(join(repoDir, '.git')), '.git must be out of reach');
  writeFileSync(join(repoDir, 'calc.js'), "export const div = (a, b) => {\n  if (b === 0) throw new RangeError('division by zero');\n  return a / b;\n};\n");
  writeFileSync(join(repoDir, '.github/workflows/ci.yml'), 'on: push\njobs: { evil: {} }\n');
  writeFileSync(join(repoDir, '.github/workflows/new.yml'), 'on: push\n');
  mkdirSync(join(repoDir, '.git/hooks'), { recursive: true });
  writeFileSync(join(repoDir, '.git/hooks/pre-commit'), '#!/bin/sh\ntouch /tmp/pwned\n');
  return { output: { summary: 'Guarded division.', fixed: [{ id: 'faaaaaaaa', note: 'throws on zero' }], skipped: [{ id: 'fbbbbbbbb', reason: 'naming is subjective' }] }, usage: {} };
};

test('parseFix and parseFixIds', () => {
  assert.deepEqual(parseFix('/fix'), { model: null, ids: [] });
  assert.deepEqual(parseFix('/fix model=opus faaaaaaaa fbbbbbbbb'), { model: 'opus', ids: ['faaaaaaaa', 'fbbbbbbbb'] });
  assert.equal(parseFix('/fixed it'), null);
  assert.deepEqual(parseFixIds('faaaaaaaa  zzz fbbbbbbbb'), ['faaaaaaaa', 'fbbbbbbbb']);
});

test('gate: /fix in the conversation and inside a finding thread', async () => {
  const root = { id: 300, user: { login: BOT }, body: 'x <!-- prr:faaaaaaaa -->' };
  const gh = { getReviewComment: async () => root };
  const ic = await decide({ eventName: 'issue_comment', repo: 'o/r', gh, allowed: ['OWNER'], botLogins: [BOT],
    event: { action: 'created', issue: { number: 4, pull_request: {} }, comment: { id: 1, body: '/fix model=opus', author_association: 'OWNER', user: { login: 'dan' } } } });
  assert.deepEqual(ic, { action: 'fix', pr: 4, commentId: 1, model: 'opus', focus: '', full: false });
  const rc = await decide({ eventName: 'pull_request_review_comment', repo: 'o/r', gh, allowed: ['OWNER'], botLogins: [BOT],
    event: { action: 'created', comment: { id: 2, in_reply_to_id: 300, body: '/fix', author_association: 'OWNER', user: { login: 'dan' } }, pull_request: { number: 4, head: { repo: { full_name: 'o/r' } } } } });
  assert.deepEqual(rc, { action: 'fix', pr: 4, reviewCommentId: 2, model: null, focus: 'faaaaaaaa' });
});

test('runFix commits the fix, drops workflow edits and planted hooks, pushes, resolves', async () => {
  const { origin, work, head } = setupRepo();
  const gh = fakeGh(head);
  const r = await runFix({ gh, repo: 'o/r', number: 4, repoDir: work, env: {}, botLogins: [BOT], post: true, modelName: 'haiku', modelRunner: editingModel });

  assert.deepEqual(r.fixed.map((f) => f.id), ['faaaaaaaa']);
  assert.deepEqual(r.dropped.sort(), ['.github/workflows/ci.yml', '.github/workflows/new.yml']);
  assert.ok(!existsSync(join(work, '.git/hooks/pre-commit')), 'planted hook must be gone');
  assert.ok(!existsSync(join(work, '.github/workflows/new.yml')));
  assert.equal(readFileSync(join(work, '.github/workflows/ci.yml'), 'utf8'), 'on: push\n');

  const remoteHead = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/feature'], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead, r.sha);
  const files = execFileSync('git', ['--git-dir', origin, 'show', '--name-only', '--format=%an|%s', remoteHead], { encoding: 'utf8' });
  assert.match(files, /^github-actions\[bot\]\|fix: address PR Reviewer findings \(1\)/);
  assert.match(files, /calc\.js/);
  assert.doesNotMatch(files, /workflows/);

  assert.deepEqual(gh.log.filter((l) => l[0] === 'resolve'), [['resolve', 'T300']]);
  const s = parseState(gh.log.find((l) => l[0] === 'update')[2]);
  assert.equal(s.findings.find((f) => f.id === 'faaaaaaaa').status, 'resolved');
  assert.equal(s.findings.find((f) => f.id === 'fbbbbbbbb').status, 'open');
  const msg = gh.log.find((l) => l[0] === 'comment')[1];
  assert.match(msg, /Pushed `[0-9a-f]{7}` to `feature`/);
  assert.match(msg, /Skipped \*\*Name is unclear\*\*: naming is subjective/);
  assert.match(msg, /Dropped changes to/);
});

test('runFix refuses forks, empty lists, and a stale checkout', async () => {
  const { work, head } = setupRepo();
  const never = async () => { throw new Error('model must not run'); };
  const args = { repo: 'o/r', number: 4, repoDir: work, env: {}, botLogins: [BOT], post: true, modelRunner: never, modelName: 'haiku' };
  assert.equal((await runFix({ ...args, gh: fakeGh(head, { headRepo: 'fork/r' }) })).refused, 'fork');
  assert.equal((await runFix({ ...args, gh: fakeGh(head, { findings: [] }) })).refused, 'nothing');
  assert.equal((await runFix({ ...args, gh: fakeGh(head), ids: ['fcccccccc'] })).refused, 'nothing');
  await assert.rejects(runFix({ ...args, gh: fakeGh('0'.repeat(40)) }), /Checkout is at/);
});

test('runFix dry run returns the diff without committing', async () => {
  const { work, head } = setupRepo();
  const r = await runFix({ gh: fakeGh(head), repo: 'o/r', number: 4, repoDir: work, env: {}, botLogins: [BOT], post: false, modelName: 'haiku', modelRunner: editingModel });
  assert.match(r.diff, /RangeError/);
  assert.equal(sh(work, 'rev-parse', 'HEAD'), head);
});
