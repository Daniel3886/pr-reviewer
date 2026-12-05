import { canComment } from './diff.mjs';
import { SEVERITIES } from './prompt.mjs';

const ICON = { critical: '🔴', major: '🟠', minor: '🟡', nit: '⚪' };
const MARKER = '<!-- ai-pr-reviewer -->';

export function normalizeFindings(findings) {
  return (findings || [])
    .filter((f) => f && typeof f.path === 'string' && typeof f.title === 'string')
    .map((f) => ({
      ...f,
      path: f.path.replace(/^\.?\/+/, '').replace(/^b\//, ''),
      line: Number(f.line),
      start_line: f.start_line == null || Number(f.start_line) === Number(f.line) ? undefined : Number(f.start_line),
      severity: SEVERITIES.includes(f.severity) ? f.severity : 'minor',
    }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

function commentBody(f) {
  let s = `${ICON[f.severity]} **${f.severity.toUpperCase()}: ${f.title}**\n\n${f.body}`;
  if (f.suggestion != null && f.suggestion !== '') {
    s += `\n\n\`\`\`suggestion\n${f.suggestion.replace(/\n$/, '')}\n\`\`\``;
  }
  return s;
}

// Splits findings into inline review comments and ones that must go in the
// summary body because their line is not part of the diff.
export function buildReview({ review, files, modelLabel, modelId, backend, usage, headSha, ignored }) {
  const findings = normalizeFindings(review.findings);
  const inline = [];
  const outside = [];
  for (const f of findings) {
    if (canComment(files, f.path, f.line, f.start_line)) {
      const c = { path: f.path, line: f.line, side: 'RIGHT', body: commentBody(f) };
      if (f.start_line) Object.assign(c, { start_line: f.start_line, start_side: 'RIGHT' });
      inline.push(c);
    } else {
      outside.push(f);
    }
  }

  const counts = SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]).filter(([, n]) => n);
  const lines = [MARKER, `## 🤖 AI review · \`${modelLabel}\``, '', review.summary.trim(), ''];
  lines.push(
    counts.length
      ? `**Findings:** ${counts.map(([s, n]) => `${ICON[s]} ${n} ${s}`).join(' · ')}`
      : '**No issues found.** ✅'
  );
  if (outside.length) {
    lines.push('', '<details open><summary>Findings outside the changed lines</summary>', '');
    for (const f of outside) {
      lines.push(`- ${ICON[f.severity]} **${f.title}** — \`${f.path}${Number.isFinite(f.line) ? `:${f.line}` : ''}\``);
      lines.push(`  ${f.body.replace(/\n/g, '\n  ')}`);
    }
    lines.push('', '</details>');
  }
  if (ignored?.length) {
    lines.push('', `<sub>Skipped ${ignored.length} ignored file(s): ${ignored.map((f) => `\`${f.path}\``).join(', ')}</sub>`);
  }
  const meta = [`model \`${modelId}\` via ${backend === 'claude' ? 'Claude Code' : 'OpenRouter'}`];
  if (usage?.turns) meta.push(`${usage.turns} turns`);
  if (usage?.costUsd != null) meta.push(`~$${Number(usage.costUsd).toFixed(3)}${backend === 'claude' ? ' API-equivalent' : ''}`);
  meta.push(`commit ${headSha.slice(0, 7)}`);
  lines.push('', `<sub>${meta.join(' · ')} · run again with \`/review model=<name> [focus]\`</sub>`);

  return {
    request: { commit_id: headSha, event: 'COMMENT', body: lines.join('\n'), comments: inline },
    inlineCount: inline.length,
    outsideCount: outside.length,
  };
}

export function redactSecrets(request, secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const clean = (s) => list.reduce((acc, sec) => acc.split(sec).join('[REDACTED]'), s);
  request.body = clean(request.body);
  for (const c of request.comments) c.body = clean(c.body);
}
