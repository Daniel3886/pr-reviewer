import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveModel } from './command.mjs';
import { DEFAULT_IGNORE, loadConfig } from './config.mjs';
import { annotateDiff, filterDiff, parseDiff, relocate, touchesAdded } from './diff.mjs';
import { buildReview, normalizeFindings, redactSecrets, redactText } from './format.mjs';
import { attachCommentIds, dedupe, findingId, mergeFindings, loadThreads, openFindings, resolveFindings, storeFindings, syncResolvedByHumans } from './findings.mjs';
import { loadGuidelines } from './guidelines.mjs';
import { loadLearnings } from './learnings.mjs';
import { checksToEvaluate, evaluate, publishCheck } from './premerge.mjs';
import { runModel } from './model.mjs';
import { REVIEW_SCHEMA, SYSTEM_PROMPT, buildUserPrompt } from './prompt.mjs';
import { embedState, findWalkthrough, upsertWalkthrough, withStatus } from './state.mjs';
import { inProgressBody, renderWalkthrough } from './walkthrough.mjs';

export async function loadPr(gh, repo, number) {
  const prData = await gh.getPull(repo, number);
  return {
    data: prData,
    pr: {
      number,
      title: prData.title,
      body: prData.body || '',
      author: prData.user?.login,
      base: prData.base.ref,
      baseSha: prData.base.sha,
      head: prData.head.ref,
      headSha: prData.head.sha,
      headRepo: prData.head.repo?.full_name,
      draft: !!prData.draft,
    },
  };
}

export function linkedIssueNumbers(body, repo, self) {
  const nums = new Set();
  const text = body || '';
  for (const m of text.matchAll(/(?:^|[^\w/&])#(\d{1,7})\b/g)) nums.add(Number(m[1]));
  const repoRe = new RegExp(`github\\.com/${repo.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/issues/(\\d+)`, 'g');
  for (const m of text.matchAll(repoRe)) nums.add(Number(m[1]));
  nums.delete(self);
  return [...nums].slice(0, 5);
}

async function loadLinkedIssues(gh, repo, pr) {
  const out = [];
  for (const n of linkedIssueNumbers(pr.body, repo, pr.number)) {
    const issue = await gh.getIssue(repo, n).catch(() => null);
    if (issue && !issue.pull_request) out.push({ number: n, title: issue.title, body: issue.body, state: issue.state });
  }
  return out;
}

export async function runReview({ gh, repo, number, modelName, focus, full = false, repoDir, post, env, checks, botLogins, onStatus = () => {}, modelRunner = runModel }) {
  const { pr } = await loadPr(gh, repo, number);
  const config = await loadConfig(gh, repo, pr.baseSha);
  const resolved = resolveModel(modelName || config.default_model, config.models || {});
  onStatus(`Reviewing ${repo}#${number} at ${pr.headSha.slice(0, 7)} with ${resolved.model} (${resolved.backend})`);

  // Post (or flip) the sticky walkthrough to "in progress" right away.
  let { comment: wt, state } = post ? await findWalkthrough(gh, repo, number, botLogins) : { comment: null, state: null };
  if (post) {
    const status = `> **Review in progress** for \`${pr.headSha.slice(0, 7)}\` with \`${resolved.label}\`…`;
    wt = await upsertWalkthrough(gh, repo, number, wt, wt ? withStatus(wt.body, status) : inProgressBody({ sha: pr.headSha, model: resolved.label }));
  }

  const finish = async (statusLine, nextState) => {
    if (!post) return;
    const body = withStatus(wt.body, statusLine);
    await gh.updateComment(repo, wt.id, nextState ? embedState(body, nextState) : body);
  };

  try {
    const ignorePatterns = [...DEFAULT_IGNORE, ...(config.ignore || [])];

    // Threads resolved by hand close their findings; the rest are "still open".
    let threads = new Map();
    if (post && state?.findings?.length) {
      threads = await loadThreads(gh, repo, number).catch((e) => {
        onStatus(`Could not load review threads: ${e.message}`);
        return new Map();
      });
      const n = syncResolvedByHumans(state, threads);
      if (n) onStatus(`${n} finding(s) were resolved by hand`);
    }
    const open = openFindings(state);

    // Incremental: only the commits pushed since the last reviewed commit.
    let range = null;
    let inc = null;
    if (state?.reviewedSha && !full) {
      if (state.reviewedSha === pr.headSha) {
        await finish(`> ✅ \`${pr.headSha.slice(0, 7)}\` was already reviewed. Comment \`/review full\` to review the whole PR again.`);
        return { skipped: true, body: 'Already reviewed.' };
      }
      const cmp = config.auto_review.incremental ? await gh.compare(repo, state.reviewedSha, pr.headSha).catch(() => null) : null;
      if (cmp?.status === 'ahead') {
        inc = filterDiff(parseDiff(await gh.compareDiff(repo, state.reviewedSha, pr.headSha)), ignorePatterns);
        range = { from: state.reviewedSha, commits: cmp.ahead_by };
        if (!inc.kept.length) {
          await finish(`> ✅ No reviewable changes in \`${state.reviewedSha.slice(0, 7)}..${pr.headSha.slice(0, 7)}\``, { ...state, reviewedSha: pr.headSha });
          return { skipped: true, body: 'No reviewable changes since the last review.' };
        }
        onStatus(`Incremental review of ${range.commits} commit(s) since ${range.from.slice(0, 7)}`);
      } else if (cmp) {
        onStatus(`History was rewritten since ${state.reviewedSha.slice(0, 7)} (${cmp.status}); reviewing the whole PR`);
      }
    }

    const allFiles = parseDiff(await gh.getPullDiff(repo, number));
    const { kept, ignored, text } = filterDiff(allFiles, ignorePatterns);
    if (!kept.length) {
      const body = '_Nothing to review: every changed file matches an ignore pattern._';
      await finish(`> Skipped \`${pr.headSha.slice(0, 7)}\`: every changed file matches an ignore pattern.`, { ...(state || {}), reviewedSha: pr.headSha });
      return { skipped: true, body };
    }

    const [guidelines, linkedIssues, labels, learnings] = await Promise.all([
      loadGuidelines(gh, repo, pr.baseSha, allFiles.map((f) => f.path).filter(Boolean), {
        names: config.guideline_files,
        budget: config.max_guidelines_chars,
      }),
      config.walkthrough?.linked_issues === false ? [] : loadLinkedIssues(gh, repo, pr),
      gh.listLabels(repo).then((ls) => ls.map((l) => l.name)).catch(() => []),
      config.learnings.enabled ? loadLearnings(gh, repo, pr.baseSha, botLogins, config.learnings.max_chars, number).catch(() => []) : [],
    ]);
    if (learnings.length) onStatus(`Learnings: ${learnings.length}`);
    if (guidelines.length) onStatus(`Guidelines: ${guidelines.map((g) => g.path).join(', ')}`);
    if (linkedIssues.length) onStatus(`Linked issues: ${linkedIssues.map((i) => `#${i.number}`).join(', ')}`);
    if (checks) onStatus(`Checks: ${checks.results.map((r) => `${r.name}=${r.skipped ? 'skipped' : r.exitCode}`).join(', ') || 'none found'}`);

    const preMergeChecks = checksToEvaluate(config.pre_merge_checks);
    // The model sees an annotated diff with real file line numbers.
    const annotated = annotateDiff(kept);
    const truncated = annotated.length > config.max_diff_chars;
    const diffText = truncated ? annotated.slice(0, config.max_diff_chars) : annotated;
    const common = { pr, focus, instructions: config.instructions, ignored, truncated, guidelines, checks, linkedIssues, labels, openFindings: open, learnings, preMergeChecks, securityReview: config.security_review, sequenceDiagram: Boolean(config.walkthrough?.sequence_diagram) };
    const incremental = range ? { from: range.from, to: pr.headSha, commits: range.commits } : null;

    let prompt;
    let extraDir;
    if (resolved.backend === 'claude') {
      extraDir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'pr-review-'));
      const diffPath = join(extraDir, 'pr.diff');
      writeFileSync(diffPath, diffText);
      if (incremental) {
        incremental.diffPath = join(extraDir, 'incremental.diff');
        writeFileSync(incremental.diffPath, annotateDiff(inc.kept).slice(0, config.max_diff_chars));
      }
      prompt = buildUserPrompt({ ...common, diffPath, incremental });
    } else {
      if (incremental) incremental.diffText = annotateDiff(inc.kept).slice(0, config.max_diff_chars);
      prompt = buildUserPrompt({ ...common, diffText, incremental, fileContents: readChangedFiles(repoDir, kept, config.max_context_chars) });
    }
    const { output: review, usage } = await modelRunner({
      resolved, system: SYSTEM_PROMPT, prompt, schema: REVIEW_SCHEMA, repoDir, extraDir, maxTurns: config.max_turns, env,
    });

    // Only keep labels that exist in the repo.
    if (review.walkthrough?.suggested_labels) {
      review.walkthrough.suggested_labels = review.walkthrough.suggested_labels.filter((l) => labels.includes(l)).slice(0, 3);
    }

    // Incremental runs only report on lines that changed since the last review.
    let findings = review.findings || [];
    if (inc) {
      const before = findings.length;
      findings = normalizeFindings(findings).map((f) => relocate(kept, f));
      findings = findings.filter((f) => touchesAdded(inc.kept, String(f.path).replace(/^\.?\/+/, ''), Number(f.line), f.start_line == null ? undefined : Number(f.start_line)));
      if (findings.length < before) onStatus(`Dropped ${before - findings.length} finding(s) outside the new commits`);
    }

    // Stable ids, then drop anything that repeats a still-open finding.
    const withIds = normalizeFindings(findings).map((f) => ({ ...f, id: findingId(f, pr.headSha) }));
    const { fresh, duplicates } = dedupe(withIds, open);
    if (duplicates.length) onStatus(`Skipped ${duplicates.length} finding(s) already reported`);

    const built = buildReview({ findings: fresh, files: kept, headSha: pr.headSha });
    const secrets = [env.CLAUDE_CODE_OAUTH_TOKEN, env.ANTHROPIC_API_KEY, env.OPENROUTER_API_KEY, gh.token];
    redactSecrets(built.request, secrets);

    const nextState = { ...(state || {}), reviewedSha: pr.headSha, runs: (state?.runs || 0) + 1, model: resolved.label };
    const openIds = new Set(open.map((f) => f.id));
    const resolutions = (review.resolved_findings || []).filter((r) => openIds.has(r.id));
    let resolvedNow = [];
    const pendingThreads = [];

    if (post) {
      if (built.findings.length) {
        const posted = await postReview(gh, repo, number, built.request);
        // Remember which review comment holds each finding, for thread replies and resolving.
        if (built.inlineCount) await attachCommentIds(gh, repo, number, posted, built.findings);
      }
      if (resolutions.length && !threads.size) threads = await loadThreads(gh, repo, number).catch(() => new Map());
      resolvedNow = await resolveFindings({ gh, repo, number, state: nextState, resolutions, threads, sha: pr.headSha, pending: pendingThreads });
      if (resolvedNow.length) onStatus(`Resolved ${resolvedNow.length} finding(s) fixed by this push`);
    } else {
      nextState.findings = structuredClone(state?.findings || []);
    }
    storeFindings(nextState, built.findings, pr.headSha);

    const premerge = evaluate({
      checks: preMergeChecks,
      verdicts: review.pre_merge_checks,
      openFindings: openFindings(nextState),
      blockOn: config.pre_merge_checks.block_on_severity,
    });

    // Chat replies may have tracked or resolved findings while this review ran.
    if (post) {
      const latest = await findWalkthrough(gh, repo, number, botLogins).catch(() => null);
      if (latest?.comment?.id === wt.id) mergeFindings(nextState, latest.state);
    }

    const walkthrough = redactText(renderWalkthrough({
      review, findings: built.findings, modelLabel: resolved.label, modelId: resolved.model, backend: resolved.backend,
      usage, headSha: pr.headSha, checks, guidelines, ignored, options: config.walkthrough, state: nextState, range,
      resolvedNow, duplicates: duplicates.length, learnings, premerge, securityMode: config.security_review,
    }), secrets);

    if (post) {
      await gh.updateComment(repo, wt.id, walkthrough);
      const via = await publishCheck(gh, repo, pr.headSha, premerge, wt.html_url).catch((e) => onStatus(`Could not publish the check: ${e.message}`));
      if (via) onStatus(`Pre-merge checks: ${premerge.conclusion} (${via})`);
      if (config.walkthrough?.auto_apply_labels && review.walkthrough?.suggested_labels?.length) {
        await gh.addLabels(repo, number, review.walkthrough.suggested_labels).catch(() => {});
      }
    }
    return { ...built, review, resolved, walkthrough, usage, resolvedNow, pendingThreads, duplicates, state: nextState, premerge };
  } catch (e) {
    if (post && wt) {
      await gh.updateComment(repo, wt.id, withStatus(wt.body, `> ❌ Review of \`${pr.headSha.slice(0, 7)}\` failed: ${String(e.message).split('\n')[0].slice(0, 200)}`)).catch(() => {});
    }
    throw e;
  }
}

export async function postReview(gh, repo, number, request) {
  try {
    return await gh.createReview(repo, number, request);
  } catch (e) {
    // If GitHub rejects an inline position, fall back to a single summary review.
    if (e.status !== 422) throw e;
    const extra = request.comments.map((c) => `- \`${c.path}:${c.line}\`\n\n${c.body}`).join('\n\n');
    return gh.createReview(repo, number, { ...request, comments: [], body: `${request.body}\n\n${extra}` });
  }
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
