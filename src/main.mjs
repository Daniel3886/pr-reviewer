#!/usr/bin/env node
// Entry point.
//   node src/main.mjs gate     (GitHub Actions: decide whether to run, parse the command)
//   node src/main.mjs review   (GitHub Actions: run the review and post it)
//   node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--focus "..."] [--post] [--repo-dir DIR]

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCommand, resolveModel } from './command.mjs';
import { filterDiff, parseDiff } from './diff.mjs';
import { buildReview, redactSecrets } from './format.mjs';
import { GitHub } from './github.mjs';
import { buildUserPrompt } from './prompt.mjs';
import { reviewWithClaude } from './backends/claude.mjs';
import { reviewWithOpenRouter } from './backends/openrouter.mjs';

const CONFIG_PATH = '.github/ai-review.json';
const DEFAULT_IGNORE = [
  '*.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum', 'poetry.lock',
  '*.min.js', '*.min.css', '*.map', '*.snap', 'dist/**', 'build/**', 'vendor/**', 'node_modules/**',
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.ico', '*.pdf', '*.woff', '*.woff2',
];
const DEFAULTS = { default_model: 'sonnet', models: {}, ignore: [], instructions: '', max_turns: 40, max_diff_chars: 300_000, max_context_chars: 200_000 };

// ---------- Actions: gate ----------

async function gate() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY;
  const allowed = (process.env.ALLOWED_ASSOCIATIONS || 'OWNER,MEMBER,COLLABORATOR').split(',').map((s) => s.trim().toUpperCase());
  const out = (k, v) => setOutput(k, v);

  const cmd = parseCommand(event.comment?.body, process.env.TRIGGER || '/review');
  if (!event.issue?.pull_request || !cmd) {
    console.log('Not a /review comment on a pull request; skipping.');
    return out('run', 'false');
  }
  const assoc = event.comment.author_association;
  if (!allowed.includes(assoc)) {
    console.log(`Commenter @${event.comment.user?.login} has association ${assoc}; only ${allowed.join(', ')} may trigger reviews.`);
    return out('run', 'false');
  }

  const gh = new GitHub(process.env.GITHUB_TOKEN);
  await gh.react(repo, event.comment.id, 'eyes');
  out('run', 'true');
  out('pr_number', String(event.issue.number));
  out('comment_id', String(event.comment.id));
  out('model', cmd.model || '');
  out('focus', cmd.focus || '');
}

function setOutput(key, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return console.log(`${key}=${value}`);
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  appendFileSync(file, `${key}<<${delim}\n${value}\n${delim}\n`);
}

// ---------- shared review flow ----------

async function runReview({ gh, repo, number, modelName, focus, repoDir, post, env, onStatus = () => {} }) {
  const prData = await gh.getPull(repo, number);
  const pr = {
    number,
    title: prData.title,
    body: prData.body || '',
    author: prData.user?.login,
    base: prData.base.ref,
    head: prData.head.ref,
    headSha: prData.head.sha,
  };

  // Config comes from the BASE branch so a PR cannot rewrite its own review rules.
  const rawConfig = await gh.getFileAtRef(repo, CONFIG_PATH, pr.base);
  let config = { ...DEFAULTS };
  if (rawConfig) {
    try { config = { ...DEFAULTS, ...JSON.parse(rawConfig) }; } catch (e) { throw new Error(`Could not parse ${CONFIG_PATH}: ${e.message}`); }
  }

  const resolved = resolveModel(modelName || config.default_model, config.models || {});
  onStatus(`Reviewing ${repo}#${number} with ${resolved.model} (${resolved.backend})`);

  const allFiles = parseDiff(await gh.getPullDiff(repo, number));
  const { kept, ignored, text } = filterDiff(allFiles, [...DEFAULT_IGNORE, ...(config.ignore || [])]);
  if (!kept.length) {
    const body = `## 🤖 AI review\n\nNothing to review: every changed file matches an ignore pattern.`;
    if (post) await gh.comment(repo, number, body);
    return { body, skipped: true };
  }

  const truncated = text.length > config.max_diff_chars;
  const diffText = truncated ? text.slice(0, config.max_diff_chars) : text;

  let result;
  if (resolved.backend === 'claude') {
    ensureClaude(env);
    const workDir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'ai-review-'));
    const diffPath = join(workDir, 'pr.diff');
    writeFileSync(diffPath, diffText);
    const prompt = buildUserPrompt({ pr, focus, instructions: config.instructions, ignored, truncated, diffPath });
    result = await reviewWithClaude({ model: resolved.model, prompt, repoDir, extraDir: workDir, maxTurns: config.max_turns, env });
  } else {
    const fileContents = readChangedFiles(repoDir, kept, config.max_context_chars);
    const prompt = buildUserPrompt({ pr, focus, instructions: config.instructions, ignored, truncated, diffText, fileContents });
    result = await reviewWithOpenRouter({ model: resolved.model, prompt, apiKey: env.OPENROUTER_API_KEY });
  }

  const built = buildReview({
    review: result.review,
    files: kept,
    modelLabel: resolved.label,
    modelId: resolved.model,
    backend: resolved.backend,
    usage: result.usage,
    headSha: pr.headSha,
    ignored,
  });

  // Defence in depth: never post a secret even if a prompt-injected model echoes one.
  redactSecrets(built.request, [env.CLAUDE_CODE_OAUTH_TOKEN, env.ANTHROPIC_API_KEY, env.OPENROUTER_API_KEY, gh.token]);

  if (post) {
    try {
      await gh.createReview(repo, number, built.request);
    } catch (e) {
      // If GitHub rejects an inline position, fall back to a single summary comment.
      if (e.status !== 422) throw e;
      const extra = built.request.comments.map((c) => `- \`${c.path}:${c.line}\`\n\n${c.body}`).join('\n\n');
      await gh.createReview(repo, number, { ...built.request, comments: [], body: `${built.request.body}\n\n${extra}` });
    }
  }
  return { ...built, review: result.review, resolved };
}

function readChangedFiles(repoDir, files, budget) {
  const out = [];
  let used = 0;
  for (const f of files) {
    if (f.deleted || !f.path) continue;
    const p = join(repoDir, f.path);
    if (!existsSync(p) || statSync(p).size > 100_000) continue;
    const content = readFileSync(p, 'utf8');
    if (content.includes('\u0000') || used + content.length > budget) continue;
    used += content.length;
    out.push({ path: f.path, content });
  }
  return out;
}

function ensureClaude(env) {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
  } catch {
    const version = env.CLAUDE_CODE_VERSION || 'latest';
    console.log(`Installing Claude Code (${version})…`);
    execFileSync('npm', ['install', '-g', `@anthropic-ai/claude-code@${version}`], { stdio: 'inherit' });
  }
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY && env.GITHUB_ACTIONS) {
    throw new Error('Claude models need the CLAUDE_CODE_OAUTH_TOKEN secret (run `claude setup-token`) or ANTHROPIC_API_KEY.');
  }
}

// ---------- Actions: review ----------

async function actionReview() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  const gh = new GitHub(env.GITHUB_TOKEN);
  // The GitHub token is only for this process; it is not passed to model backends.
  const modelEnv = { ...env };
  delete modelEnv.GITHUB_TOKEN;
  try {
    const r = await runReview({
      gh, repo, number,
      modelName: env.MODEL || null,
      focus: env.FOCUS || null,
      repoDir: env.GITHUB_WORKSPACE,
      post: true,
      env: modelEnv,
      onStatus: console.log,
    });
    if (!r.skipped) console.log(`Posted review: ${r.inlineCount} inline, ${r.outsideCount} in summary.`);
    if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, 'rocket');
  } catch (e) {
    console.error(e);
    const runUrl = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
    await gh.comment(repo, number, `## 🤖 AI review failed\n\n${e.message.slice(0, 3000)}\n\n[Workflow run](${runUrl})`).catch(() => {});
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
    console.error('Usage: node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--focus "..."] [--post] [--repo-dir DIR]');
    process.exit(2);
  }
  const [, repo, num] = m;
  const token = process.env.GITHUB_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  const gh = new GitHub(token);

  let repoDir = opt('repo-dir') ? resolve(opt('repo-dir')) : null;
  if (!repoDir) {
    repoDir = mkdtempSync(join(tmpdir(), 'ai-review-repo-'));
    console.error(`Cloning ${repo} PR #${num} into ${repoDir}…`);
    execFileSync('gh', ['repo', 'clone', repo, repoDir, '--', '--depth', '1', '--quiet'], { stdio: 'inherit' });
    execFileSync('git', ['fetch', '--quiet', '--depth', '1', 'origin', `pull/${num}/head:ai-review-pr`], { cwd: repoDir, stdio: 'inherit' });
    execFileSync('git', ['checkout', '--quiet', 'ai-review-pr'], { cwd: repoDir, stdio: 'inherit' });
  }

  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  const post = argv.includes('--post');
  const r = await runReview({ gh, repo, number: Number(num), modelName: opt('model'), focus: opt('focus'), repoDir, post, env, onStatus: (s) => console.error(s) });
  if (r.skipped) return console.log(r.body);
  console.log(r.request.body);
  for (const c of r.request.comments) console.log(`\n--- ${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}\n${c.body}`);
  console.error(post ? '\nPosted to the PR.' : '\n(dry run: pass --post to publish this review)');
}

const [mode, ...rest] = process.argv.slice(2);
const modes = { gate, review: actionReview, local: () => local(rest) };
if (!modes[mode]) {
  console.error('Usage: main.mjs gate | review | local <PR> [options]');
  process.exit(2);
}
await modes[mode]();
