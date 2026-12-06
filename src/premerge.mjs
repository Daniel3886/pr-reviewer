// Pre-merge checks: plain-English rules the model evaluates on every review,
// plus a severity gate on open findings. The result is published as a GitHub
// check run named "PR Reviewer", which branch protection can require.

import { SEVERITIES } from './prompt.mjs';

export const CHECK_NAME = 'PR Reviewer';
const MODES = ['off', 'warning', 'error'];

export const BUILTIN_CHECKS = {
  description: 'The PR description explains what changed and why, in enough detail for a reviewer who has not seen the work.',
  linked_issues: 'Every issue linked from the description is fully addressed by the changes.',
};

// The list of checks the model must evaluate: [{ name, instructions, mode }].
export function checksToEvaluate(cfg = {}) {
  const out = [];
  for (const [name, instructions] of Object.entries(BUILTIN_CHECKS)) {
    const mode = cfg[name] ?? (name === 'description' ? 'warning' : 'off');
    if (MODES.includes(mode) && mode !== 'off') out.push({ name, instructions, mode });
  }
  for (const c of cfg.custom || []) {
    if (!c?.name || !c?.instructions) continue;
    const mode = MODES.includes(c.mode) ? c.mode : 'warning';
    if (mode !== 'off') out.push({ name: String(c.name).slice(0, 60), instructions: String(c.instructions).slice(0, 2000), mode });
  }
  return out;
}

// Combines the model's verdicts with the checks' modes and the severity gate.
export function evaluate({ checks, verdicts = [], openFindings = [], blockOn = 'none' }) {
  const rows = checks.map((c) => {
    const v = verdicts.find((x) => x.name === c.name);
    const status = ['pass', 'fail', 'inconclusive'].includes(v?.status) ? v.status : 'inconclusive';
    return { ...c, status, explanation: v?.explanation || 'The model gave no verdict.' };
  });

  const limit = SEVERITIES.indexOf(blockOn);
  if (limit >= 0) {
    const blocking = openFindings.filter((f) => SEVERITIES.indexOf(f.severity) <= limit);
    rows.push({
      name: `no open ${blockOn}+ findings`, mode: 'error', status: blocking.length ? 'fail' : 'pass',
      explanation: blocking.length ? `${blocking.length} open: ${blocking.slice(0, 3).map((f) => f.title).join('; ')}` : 'None open.',
    });
  }

  const failed = (mode) => rows.some((r) => r.mode === mode && r.status === 'fail');
  const conclusion = failed('error') ? 'failure' : failed('warning') ? 'neutral' : 'success';
  return { rows, conclusion };
}

const RESULT = { pass: 'Pass', fail: 'Fail', inconclusive: 'Unclear' };

export function premergeSection(result) {
  if (!result?.rows.length) return [];
  const lines = ['### Pre-merge checks', '', '| Result | Check | Mode | Notes |', '|---|---|---|---|'];
  for (const r of result.rows) {
    const result = r.status === 'fail' && r.mode === 'warning' ? 'Warning' : RESULT[r.status];
    lines.push(`| ${result} | ${r.name} | ${r.mode} | ${String(r.explanation).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|')} |`);
  }
  return [...lines, ''];
}

// Check runs need a GitHub App token (GITHUB_TOKEN is one). A personal token
// (local --post) falls back to a commit status with the same name.
export async function publishCheck(gh, repo, sha, result, summaryUrl) {
  const failedRows = result.rows.filter((r) => r.status === 'fail');
  const title = result.conclusion === 'success'
    ? 'All pre-merge checks passed'
    : `${failedRows.length} check(s) failed: ${failedRows.map((r) => r.name).join(', ')}`.slice(0, 120);
  const summary = [...premergeSection(result), summaryUrl ? `[Walkthrough](${summaryUrl})` : ''].join('\n');
  try {
    await gh.createCheckRun(repo, {
      name: CHECK_NAME, head_sha: sha, status: 'completed', conclusion: result.conclusion,
      output: { title, summary: summary.slice(0, 60000) },
      ...(summaryUrl ? { details_url: summaryUrl } : {}),
    });
    return 'check-run';
  } catch (e) {
    if (e.status !== 403 && e.status !== 404) throw e;
    await gh.createStatus(repo, sha, {
      context: CHECK_NAME, state: result.conclusion === 'failure' ? 'failure' : 'success',
      description: title.slice(0, 140), ...(summaryUrl ? { target_url: summaryUrl } : {}),
    });
    return 'status';
  }
}
