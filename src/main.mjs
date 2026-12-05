#!/usr/bin/env node
// Entry point.
//   GitHub Actions (see action.yml, gate/action.yml, checks/action.yml):
//     node src/main.mjs gate          decide whether to run, parse the /review command
//     node src/main.mjs checks-plan   decide which test/lint commands to run (has a read-only token)
//     node src/main.mjs checks-run    run them on the PR head (no token, no secrets)
//     node src/main.mjs review        run the model and post the review
//   Local:
//     node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--packs db,ci] [--mode mentor] [--focus "..."] [--run-checks] [--post] [--repo-dir DIR]

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseCommand, resolveMode, resolveModel } from './command.mjs';
import { resolvePacks } from './packs.mjs';
import { DEFAULT_IGNORE, loadConfig } from './config.mjs';
import { parseChecksFile, planChecks, runChecks, scrubEnv } from './checks.mjs';
import { filterDiff, parseDiff } from './diff.mjs';
import { buildReview, redactSecrets } from './format.mjs';
import { GitHub } from './github.mjs';
import { loadGuidelines } from './guidelines.mjs';
import { buildUserPrompt } from './prompt.mjs';
import { reviewWithClaude } from './backends/claude.mjs';
import { reviewWithOpenRouter } from './backends/openrouter.mjs';

// ---------- Actions: gate ----------

async function gate() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY;
  const allowed = (process.env.ALLOWED_ASSOCIATIONS || 'OWNER,MEMBER,COLLABORATOR').split(',').map((s) => s.trim().toUpperCase());

  const cmd = parseCommand(event.comment?.body, process.env.TRIGGER || '/review');
  if (!event.issue?.pull_request || !cmd) {
    console.log('Not a /review comment on a pull request; skipping.');
    return setOutput('run', 'false');
  }
  const assoc = event.comment.author_association;
  if (!allowed.includes(assoc)) {
    console.log(`Commenter @${event.comment.user?.login} has association ${assoc}; only ${allowed.join(', ')} may trigger reviews.`);
    return setOutput('run', 'false');
  }

  const gh = new GitHub(process.env.GITHUB_TOKEN);
  try {
    resolvePacks(cmd.packs);
    if (cmd.mode) resolveMode(cmd.mode);
  } catch (e) {
    await gh.react(repo, event.comment.id, 'confused');
    await gh.comment(repo, event.issue.number, `## 🤖 PR Reviewer\n\n${e.message}`).catch(() => {});
    return setOutput('run', 'false');
  }
  await gh.react(repo, event.comment.id, 'eyes');
  setOutput('run', 'true');
  setOutput('pr_number', String(event.issue.number));
  setOutput('comment_id', String(event.comment.id));
  setOutput('model', cmd.model || '');
  setOutput('focus', cmd.focus || '');
  setOutput('mode', cmd.mode || '');
  setOutput('packs', cmd.packs.join(','));
}

function splitList(s) {
  return (s || '').split(',').map((x) => x.trim()).filter(Boolean);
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
  // Unknown pack names were rejected by the gate; ignore anything else rather than fail the job.
  const packs = splitList(env.PACKS).concat(config.packs || []).filter((n, i, a) => a.indexOf(n) === i);
  let resolved = [];
  try { resolved = resolvePacks(packs); } catch (e) { console.log(e.message); }
  const plan = planChecks(env.GITHUB_WORKSPACE, config.checks, resolved);
  writeJson(env.CHECKS_PLAN, plan);
  console.log(`Checks (${plan.source}): setup=${JSON.stringify(plan.setup)} commands=${JSON.stringify(plan.commands)}`);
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

// ---------- shared review flow ----------

async function runReview({ gh, repo, number, modelName, focus, packs: requestedPacks = [], mode: requestedMode = null, repoDir, post, env, checks, onStatus = () => {} }) {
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

  const config = await loadConfig(gh, repo, prData.base.sha);
  const resolved = resolveModel(modelName || config.default_model, config.models || {});
  const packs = resolvePacks(requestedPacks, config.packs);
  const mode = resolveMode(requestedMode || config.mode);
  onStatus(`Reviewing ${repo}#${number} with ${resolved.model} (${resolved.backend})${packs.length ? ` packs=${packs.join(',')}` : ''}${mode !== 'standard' ? ` mode=${mode}` : ''}`);

  const allFiles = parseDiff(await gh.getPullDiff(repo, number));
  const { kept, ignored, text } = filterDiff(allFiles, [...DEFAULT_IGNORE, ...(config.ignore || [])]);
  if (!kept.length) {
    const body = `## 🤖 PR Reviewer\n\nNothing to review: every changed file matches an ignore pattern.`;
    if (post) await gh.comment(repo, number, body);
    return { body, skipped: true };
  }

  const guidelines = await loadGuidelines(gh, repo, prData.base.sha, allFiles.map((f) => f.path).filter(Boolean), {
    names: config.guideline_files,
    budget: config.max_guidelines_chars,
  });
  if (guidelines.length) onStatus(`Guidelines: ${guidelines.map((g) => g.path).join(', ')}`);
  if (checks) onStatus(`Checks: ${checks.results.map((r) => `${r.name}=${r.skipped ? 'skipped' : r.exitCode}`).join(', ') || 'none found'}`);

  const truncated = text.length > config.max_diff_chars;
  const diffText = truncated ? text.slice(0, config.max_diff_chars) : text;
  const common = { pr, focus, instructions: config.instructions, ignored, truncated, guidelines, checks, packs, mode };

  let result;
  if (resolved.backend === 'claude') {
    ensureClaude(env);
    const workDir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'pr-review-'));
    const diffPath = join(workDir, 'pr.diff');
    writeFileSync(diffPath, diffText);
    const prompt = buildUserPrompt({ ...common, diffPath });
    result = await reviewWithClaude({ model: resolved.model, prompt, repoDir, extraDir: workDir, maxTurns: config.max_turns, env });
  } else {
    const fileContents = readChangedFiles(repoDir, kept, config.max_context_chars);
    const prompt = buildUserPrompt({ ...common, diffText, fileContents });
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
    checks,
    guidelines,
    packs,
    mode,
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

function readChecks(path) {
  if (!path || !existsSync(path)) return null;
  return parseChecksFile(readFileSync(path, 'utf8'));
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
      packs: splitList(env.PACKS),
      mode: env.MODE || null,
      repoDir: env.GITHUB_WORKSPACE,
      post: true,
      env: modelEnv,
      checks: readChecks(env.CHECKS_PATH),
      onStatus: console.log,
    });
    if (!r.skipped) console.log(`Posted review: ${r.inlineCount} inline, ${r.outsideCount} in summary.`);
    if (env.COMMENT_ID) await gh.react(repo, env.COMMENT_ID, 'rocket');
  } catch (e) {
    console.error(e);
    const runUrl = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
    await gh.comment(repo, number, `## 🤖 PR Reviewer failed\n\n${e.message.slice(0, 3000)}\n\n[Workflow run](${runUrl})`).catch(() => {});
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
    console.error('Usage: node src/main.mjs local <owner/repo#N | PR URL> [--model X] [--packs db,ci] [--mode mentor] [--focus "..."] [--run-checks] [--post] [--repo-dir DIR]');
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
  const packs = splitList(opt('packs')).map((p) => p.replace(/^\+/, ''));
  let checks = null;
  if (argv.includes('--run-checks')) {
    const prData = await gh.getPull(repo, Number(num));
    const config = await loadConfig(gh, repo, prData.base.sha);
    const plan = planChecks(repoDir, config.checks, resolvePacks(packs, config.packs));
    console.error(`Running checks (${plan.source}): ${[...plan.setup, ...plan.commands.map((c) => c.run)].join(' ; ') || 'none'}`);
    checks = await runChecks(plan, repoDir, { env: scrubEnv(process.env), log: (s) => console.error(`  ${s}`) });
  }

  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  const post = argv.includes('--post');
  const r = await runReview({ gh, repo, number: Number(num), modelName: opt('model'), focus: opt('focus'), packs, mode: opt('mode'), repoDir, post, env, checks, onStatus: (s) => console.error(s) });
  if (r.skipped) return console.log(r.body);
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
