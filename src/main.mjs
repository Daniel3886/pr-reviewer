#!/usr/bin/env node
// Entry point.
//   GitHub Actions (see action.yml, gate/action.yml, checks/action.yml):
//     node src/main.mjs gate          decide what to do for this event (and handle pause/resume/help)
//     node src/main.mjs checks-plan   decide which test/lint commands to run (has a read-only token)
//     node src/main.mjs checks-run    run them on the PR head (no token, no secrets)
//     node src/main.mjs review        run the model, post the review and the walkthrough
//   Local:
//     node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--focus "..."] [--run-checks] [--post] [--repo-dir DIR]

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { parseChecksFile, planChecks, runChecks, scrubEnv } from './checks.mjs';
import { decide, handleControl } from './gate.mjs';
import { GitHub } from './github.mjs';
import { runChat } from './chat.mjs';
import { parseThreadIds, resolveAllThreads, resolveBotThreads } from './findings.mjs';
import { parseFixIds, runFix } from './fix.mjs';
import { embedState, findWalkthrough } from './state.mjs';
import { refreshOpenBlock } from './walkthrough.mjs';
import { runReview } from './review.mjs';

const ACTIONS_BOT = 'github-actions[bot]';

// ---------- Actions: gate ----------

async function gate() {
  const env = process.env;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = env.GITHUB_REPOSITORY;
  const allowed = (env.ALLOWED_ASSOCIATIONS || 'OWNER,MEMBER,COLLABORATOR').split(',').map((s) => s.trim().toUpperCase());
  const gh = new GitHub(env.GITHUB_TOKEN);
  const botLogins = [ACTIONS_BOT];

  const d = await decide({ eventName: env.GITHUB_EVENT_NAME, event, repo, gh, allowed, trigger: env.TRIGGER || '/review', botLogins });
  if (d.action === 'none') {
    console.log(`Nothing to do: ${d.reason}`);
    return setOutput('action', 'none');
  }
  if (['pause', 'resume', 'help', 'learn'].includes(d.action)) {
    await handleControl({ action: d.action, gh, repo, number: d.pr, commentId: d.commentId, botLogins, text: d.focus, author: d.author });
    console.log(`Handled /review ${d.action}`);
    return setOutput('action', 'none');
  }

  if (d.commentId) await gh.react(repo, d.commentId, 'eyes');
  if (d.reviewCommentId) await gh.reactReviewComment(repo, d.reviewCommentId, 'eyes');
  console.log(`Action: ${d.action} on #${d.pr}${d.auto ? ' (automatic)' : ''}`);
  setOutput('action', d.action);
  setOutput('pr_number', String(d.pr));
  setOutput('comment_id', d.commentId ? String(d.commentId) : '');
  setOutput('review_comment_id', d.reviewCommentId ? String(d.reviewCommentId) : '');
  setOutput('model', d.model || '');
  setOutput('focus', d.focus || '');
  setOutput('full', d.full ? 'true' : 'false');
}

function setOutput(key, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return console.log(`${key}=${value}`);
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  appendFileSync(file, `${key}<<${delim}\n${value}\n${delim}\n`);
}

// ---------- Actions: checks ----------

async function checksPlan() {
  const env = process.env;
  const gh = new GitHub(env.GITHUB_TOKEN);
  const pr = await gh.getPull(env.GITHUB_REPOSITORY, Number(env.PR_NUMBER));
  const config = await loadConfig(gh, env.GITHUB_REPOSITORY, pr.base.sha);
  const files = await gh.listPullFiles(env.GITHUB_REPOSITORY, Number(env.PR_NUMBER));
  const changedFiles = files.filter((f) => f.status !== 'removed').map((f) => f.filename);
  const plan = planChecks(env.GITHUB_WORKSPACE, config.checks, { changedFiles, tools: config.tools });
  writeJson(env.CHECKS_PLAN, plan);
  console.log(`Checks (${plan.source}): tools=${plan.tools.map((t) => t.name).join(',') || 'none'} setup=${JSON.stringify(plan.setup)} commands=${JSON.stringify(plan.commands)}`);
}

async function checksRun() {
  const env = process.env;
  const plan = JSON.parse(readFileSync(env.CHECKS_PLAN, 'utf8'));
  const result = await runChecks(plan, env.GITHUB_WORKSPACE, { log: console.log });
  writeJson(env.CHECKS_OUT, result);
  for (const r of result.results) console.log(`${r.name}: ${r.skipped ? 'skipped' : `exit ${r.exitCode}`}`);
}

function writeJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
}

function readChecks(path) {
  if (!path || !existsSync(path)) return null;
  return parseChecksFile(readFileSync(path, 'utf8'));
}

// The token is only for this process; model backends get an env without it.
function modelEnv(env) {
  const out = { ...env };
  delete out.GITHUB_TOKEN;
  return out;
}

// ---------- Actions: chat ----------

async function actionChat() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  const gh = new GitHub(env.GITHUB_TOKEN);
  const kind = env.ACTION === 'chat' ? 'thread' : 'ask';
  try {
    const r = await runChat({
      gh, repo, number, kind,
      reviewCommentId: Number(env.REVIEW_COMMENT_ID) || null,
      question: env.FOCUS || '',
      modelName: env.MODEL || null,
      repoDir: env.GITHUB_WORKSPACE,
      env: modelEnv(env),
      botLogins: [ACTIONS_BOT],
      post: true,
      onStatus: console.log,
    });
    setOutput('resolve_threads', r.pendingThreads.join(' '));
  } catch (e) {
    console.error(e);
    const msg = `Sorry, I couldn't answer: ${e.message.split('\n')[0].slice(0, 300)}`;
    if (kind === 'thread' && env.REVIEW_COMMENT_ID) {
      const c = await gh.getReviewComment(repo, env.REVIEW_COMMENT_ID).catch(() => null);
      await gh.replyToReviewComment(repo, number, c?.in_reply_to_id || env.REVIEW_COMMENT_ID, msg).catch(() => {});
    } else {
      await gh.comment(repo, number, msg).catch(() => {});
    }
    process.exitCode = 1;
  }
}

// ---------- Actions: review ----------

async function actionResolve() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  const gh = new GitHub(env.GITHUB_TOKEN);
  const botLogins = [ACTIONS_BOT];
  const { comment, state } = await findWalkthrough(gh, repo, number, botLogins);
  const n = await resolveAllThreads({ gh, repo, number, state, botLogins });
  if (comment) await gh.updateComment(repo, comment.id, embedState(refreshOpenBlock(comment.body, state), state));
  console.log(`Resolved ${n} thread(s)`);
  if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, '+1');
}

// Runs in the threads job, the only one besides /fix with contents: write.
async function actionResolveThreads() {
  const env = process.env;
  const ids = parseThreadIds(env.THREADS);
  const n = await resolveBotThreads({ gh: new GitHub(env.GITHUB_TOKEN), repo: env.GITHUB_REPOSITORY, number: Number(env.PR_NUMBER), ids, botLogins: [ACTIONS_BOT] });
  console.log(`Resolved ${n} of ${ids.length} deferred thread(s)`);
}

async function actionFix() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  const gh = new GitHub(env.GITHUB_TOKEN);
  try {
    const r = await runFix({
      gh, repo, number, ids: parseFixIds(env.FOCUS), modelName: env.MODEL || null, repoDir: env.GITHUB_WORKSPACE,
      env: modelEnv(env), botLogins: [ACTIONS_BOT], post: true, pushToken: env.GITHUB_TOKEN, onStatus: console.log,
    });
    if (r.sha) console.log(`Pushed ${r.sha}: ${r.fixed.length} fixed, ${r.skipped.length} skipped`);
    if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, r.sha ? 'rocket' : 'confused');
  } catch (e) {
    console.error(e);
    await gh.comment(repo, number, `\`/fix\` failed: ${e.message.split('\n')[0].slice(0, 400)}`).catch(() => {});
    process.exitCode = 1;
  }
}

async function actionReview() {
  if (process.env.ACTION === 'fix') return actionFix();
  if (process.env.ACTION === 'chat' || process.env.ACTION === 'ask') return actionChat();
  if (process.env.ACTION === 'resolve') return actionResolve();
  if (process.env.ACTION === 'resolve-threads') return actionResolveThreads();
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  const gh = new GitHub(env.GITHUB_TOKEN);
  try {
    const r = await runReview({
      gh, repo, number,
      modelName: env.MODEL || null,
      focus: env.FOCUS || null,
      full: env.FULL === 'true',
      repoDir: env.GITHUB_WORKSPACE,
      post: true,
      env: modelEnv(env),
      checks: readChecks(env.CHECKS_PATH),
      botLogins: [ACTIONS_BOT],
      onStatus: console.log,
    });
    if (!r.skipped) console.log(`Posted review: ${r.inlineCount} inline, ${r.outsideCount} outside the diff.`);
    setOutput('resolve_threads', (r.pendingThreads || []).join(' '));
    if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, 'rocket');
  } catch (e) {
    console.error(e);
    const runUrl = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
    await gh.comment(repo, number, `## PR Reviewer failed\n\n${e.message.slice(0, 3000)}\n\n[Workflow run](${runUrl})`).catch(() => {});
    if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, 'confused');
    process.exitCode = 1;
  }
}

// ---------- local CLI ----------

async function local(argv) {
  const target = argv[0];
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i > -1 ? argv[i + 1] : null; };
  const m = target?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/) || target?.match(/^([^/\s]+\/[^#\s]+)#(\d+)$/);
  if (!m) {
    console.error('Usage: node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--focus "..."] [--run-checks] [--ask "question"] [--post] [--repo-dir DIR]');
    process.exit(2);
  }
  const [, repo, num] = m;
  const token = process.env.GITHUB_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  const gh = new GitHub(token);

  let repoDir = opt('repo-dir') ? resolve(opt('repo-dir')) : null;
  if (!repoDir) {
    repoDir = mkdtempSync(join(tmpdir(), 'pr-review-repo-'));
    console.error(`Cloning ${repo} PR #${num} into ${repoDir}…`);
    execFileSync('gh', ['repo', 'clone', repo, repoDir, '--', '--depth', '1', '--quiet'], { stdio: 'inherit' });
    execFileSync('git', ['fetch', '--quiet', '--depth', '1', 'origin', `pull/${num}/head:pr-review-head`], { cwd: repoDir, stdio: 'inherit' });
    execFileSync('git', ['checkout', '--quiet', 'pr-review-head'], { cwd: repoDir, stdio: 'inherit' });
  }

  // Running checks executes the PR's code on this machine: opt-in only.
  let checks = null;
  if (argv.includes('--run-checks')) {
    const prData = await gh.getPull(repo, Number(num));
    const config = await loadConfig(gh, repo, prData.base.sha);
    const files = await gh.listPullFiles(repo, Number(num));
    const changedFiles = files.filter((f) => f.status !== 'removed').map((f) => f.filename);
    const plan = planChecks(repoDir, config.checks, { changedFiles, tools: config.tools });
    console.error(`Running checks (${plan.source}): ${[...plan.tools.map((t) => t.label), ...plan.setup, ...plan.commands.map((c) => c.run)].join(' ; ') || 'none'}`);
    checks = await runChecks(plan, repoDir, { env: scrubEnv(process.env), log: (s) => console.error(`  ${s}`) });
  }

  const post = argv.includes('--post');
  if (opt('ask')) {
    const c = await runChat({
      gh, repo, number: Number(num), kind: 'ask', question: opt('ask'), modelName: opt('model'), repoDir, post,
      env: modelEnv(process.env), botLogins: [await gh.whoami()], onStatus: (s) => console.error(s),
    });
    console.log(c.body);
    return;
  }
  const r = await runReview({
    gh, repo, number: Number(num), modelName: opt('model'), focus: opt('focus'), repoDir, post,
    env: modelEnv(process.env), checks, botLogins: [await gh.whoami()], onStatus: (s) => console.error(s),
  });
  if (r.skipped) return console.log(r.body);
  console.log(r.walkthrough.replace(/\n\n<!-- pr-reviewer-state:[^>]+-->$/, ''));
  console.log('\n==================== review ====================');
  console.log(r.request.body);
  for (const c of r.request.comments) console.log(`\n--- ${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}\n${c.body}`);
  console.error(post ? '\nPosted to the PR.' : '\n(dry run: pass --post to publish this review)');
}

const [mode, ...rest] = process.argv.slice(2);
const modes = { gate, 'checks-plan': checksPlan, 'checks-run': checksRun, review: actionReview, local: () => local(rest) };
if (!modes[mode]) {
  console.error('Usage: main.mjs gate | checks-plan | checks-run | review | local <PR> [options]');
  process.exit(2);
}
await modes[mode]();
