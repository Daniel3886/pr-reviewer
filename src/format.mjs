import { canComment, linesText, relocate } from './diff.mjs';
import { neutralizeMarkers } from './learnings.mjs';
import { CATEGORIES, SEVERITIES } from './prompt.mjs';

export const ICON = { critical: '🔴', major: '🟠', minor: '🟡', nit: '⚪' };
export const REVIEW_MARKER = '<!-- pr-reviewer:review -->';
export const CATEGORY_LABEL = {
  bug: 'Bug', security: 'Security', concurrency: 'Concurrency', data: 'Data integrity', performance: 'Performance', tests: 'Tests', lint: 'Lint',
  guidelines: 'Guidelines', docs: 'Docs', maintainability: 'Maintainability',
};

export function normalizeFindings(findings) {
  return (findings || [])
    .filter((f) => f && typeof f.path === 'string' && typeof f.title === 'string')
    .map((f) => ({
      ...f,
      path: f.path.replace(/^\.?\/+/, '').replace(/^b\//, ''),
      line: Number(f.line),
      start_line: f.start_line == null || Number(f.start_line) === Number(f.line) ? undefined : Number(f.start_line),
      severity: SEVERITIES.includes(f.severity) ? f.severity : 'minor',
      category: CATEGORIES.includes(f.category) ? f.category : 'bug',
      body: String(f.body ?? ''),
    }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

export function commentBody(f) {
  let s = `${ICON[f.severity]} **${f.severity.toUpperCase()} · ${CATEGORY_LABEL[f.category]}: ${f.title}**\n\n${f.body}`;
  if (f.suggestion != null && f.suggestion !== '') {
    s += `\n\n\`\`\`suggestion\n${f.suggestion.replace(/\n$/, '')}\n\`\`\``;
  }
  s += f.id ? `\n\n<!-- prr:${f.id} -->` : '\n\n<!-- prr -->';
  return s;
}

// Splits findings into inline review comments and ones that must go in the
// review body because their line is not part of the diff.
export function buildReview({ findings: raw, files, headSha, footer = '' }) {
  // Fix wrong line numbers using the quoted line text before deciding inline vs outside.
  const findings = normalizeFindings(raw).map((f) => relocate(files, f));
  const inline = [];
  const outside = [];
  for (const f of findings) {
    if (canComment(files, f.path, f.line, f.start_line)) {
      // Drop a suggestion that would not change anything.
      const current = linesText(files, f.path, f.start_line ?? f.line, f.line);
      if (f.suggestion != null && current != null && f.suggestion.replace(/\n$/, '') === current) delete f.suggestion;
      const c = { path: f.path, line: f.line, side: 'RIGHT', body: commentBody(f) };
      if (f.start_line) Object.assign(c, { start_line: f.start_line, start_side: 'RIGHT' });
      inline.push(c);
      f.inline = true;
    } else {
      outside.push(f);
    }
  }

  const lines = [REVIEW_MARKER, `**Actionable comments posted: ${inline.length}**`];
  if (outside.length) {
    lines.push('', `<details open><summary>⚠️ ${outside.length} finding(s) outside the changed lines</summary>`, '');
    for (const f of outside) {
      lines.push(`- ${ICON[f.severity]} **${CATEGORY_LABEL[f.category]}: ${f.title}** — \`${f.path}${Number.isFinite(f.line) ? `:${f.line}` : ''}\``);
      lines.push(`  ${f.body.replace(/\n/g, '\n  ')}`);
    }
    lines.push('', '</details>');
  }
  if (footer) lines.push('', footer);

  return {
    request: { commit_id: headSha, event: 'COMMENT', body: lines.join('\n'), comments: inline },
    findings,
    inlineCount: inline.length,
    outsideCount: outside.length,
  };
}

export function severityCounts(findings) {
  return SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]).filter(([, n]) => n);
}

// Deterministic table of check results, built from the raw results rather than the model's words.
export function checksSection(checks) {
  if (!checks) return [];
  if (!checks.results.length) return ['', '<sub>No tests or linters detected. Configure them under `checks` in `.github/pr-review.json`.</sub>'];
  const rows = checks.results.map((r) => {
    const icon = r.skipped ? '–' : r.timedOut ? '⚠️' : r.exitCode === 0 ? '✅' : '❌';
    const status = r.skipped ? 'skipped' : r.timedOut ? 'timed out' : r.exitCode === 0 ? 'passed' : `exit ${r.exitCode}`;
    const secs = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : '';
    return `| ${icon} | ${r.phase === 'setup' ? 'setup' : r.phase === 'tool' ? `${r.name} (tool)` : r.name} | \`${r.run.replace(/\|/g, '\\|')}\` | ${status} | ${secs} |`;
  });
  return ['', '<details><summary>Checks</summary>', '', '| | Check | Command | Result | Time |', '|---|---|---|---|---|', ...rows, '', '</details>'];
}

export function redactSecrets(request, secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const clean = (s) => neutralizeMarkers(list.reduce((acc, sec) => acc.split(sec).join('[REDACTED]'), s));
  request.body = clean(request.body);
  for (const c of request.comments || []) c.body = clean(c.body);
}

export function redactText(text, secrets) {
  const req = { body: text, comments: [] };
  redactSecrets(req, secrets);
  return req.body;
}

// GitHub turns a bare @word into a mention: it notifies that account (or team) and links it.
// Bot output must never do that, so every @word outside code is wrapped in backticks.
// Code blocks and inline code are left alone (mentions don't fire there, and suggestion
// blocks must stay byte-exact). Emails (a@b.com) are not mentions and are untouched.
const MENTION = /(^|[^A-Za-z0-9`_])@([A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?)/g;

export function noMentions(text) {
  if (typeof text !== 'string' || !text.includes('@')) return text;
  const out = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      out.push(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.trim().slice(m[1].length).trim()) fence = null;
      continue;
    }
    if (m) { fence = m[1]; out.push(line); continue; }
    // Split on inline code spans and only rewrite the parts outside them.
    out.push(line.split(/(`+[^`]*`+)/).map((part, i) => (i % 2 ? part : part.replace(MENTION, '$1`@$2`'))).join(''));
  }
  return out.join('\n');
}

// Applies noMentions to every text field GitHub renders as Markdown in a write request.
export function scrubMentions(value) {
  if (Array.isArray(value)) return value.map(scrubMentions);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = typeof v === 'string' && ['body', 'summary', 'text', 'description'].includes(k) ? noMentions(v) : scrubMentions(v);
    }
    return out;
  }
  return value;
}
