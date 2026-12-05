import { canComment, linesText } from './diff.mjs';
import { CATEGORIES, SEVERITIES } from './prompt.mjs';

const ICON = { critical: '🔴', major: '🟠', minor: '🟡', nit: '⚪' };
const MARKER = '<!-- pr-reviewer -->';
const CATEGORY_LABEL = {
  bug: 'Bug', security: 'Security', performance: 'Performance', tests: 'Tests', lint: 'Lint',
  guidelines: 'Guidelines', docs: 'Docs', maintainability: 'Maintainability',
  database: 'Database', ci: 'CI', docker: 'Docker', production: 'Production',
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
    }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

function commentBody(f) {
  let s = `${ICON[f.severity]} **${f.severity.toUpperCase()} · ${CATEGORY_LABEL[f.category]}: ${f.title}**\n\n${f.body}`;
  if (f.suggestion != null && f.suggestion !== '') {
    s += `\n\n\`\`\`suggestion\n${f.suggestion.replace(/\n$/, '')}\n\`\`\``;
  }
  s += mentorBlock(f);
  return s;
}

function mentorBlock(f) {
  const parts = [];
  if (f.concept?.trim() || f.why_it_matters?.trim()) {
    parts.push(`> 🎓 ${f.concept?.trim() ? `**${f.concept.trim()}**${f.why_it_matters?.trim() ? ': ' : ''}` : ''}${(f.why_it_matters || '').trim().replace(/\n/g, '\n> ')}`);
  }
  if (f.interview_question?.trim()) {
    parts.push(`<details><summary>Interview question</summary>\n\n${f.interview_question.trim()}\n\n</details>`);
  }
  return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

// Questions with the model answer folded away, so the author can try first.
export function studySection(notes) {
  const list = (notes || []).filter((n) => n?.question?.trim());
  if (!list.length) return [];
  const out = ['', '<details open><summary>🎓 Interview prep: questions about this PR</summary>', ''];
  list.forEach((n, i) => {
    const where = n.path ? ` · \`${n.path}${Number.isFinite(Number(n.line)) && n.line ? `:${n.line}` : ''}\`` : '';
    out.push(`${i + 1}. **${(n.topic || 'Design').trim()}**${where}: ${n.question.trim()}`);
    out.push(`   <details><summary>Model answer</summary>`, '', `   ${String(n.answer || '').trim().replace(/\n/g, '\n   ')}`, '', '   </details>', '');
  });
  out.push('</details>');
  return out;
}

// Splits findings into inline review comments and ones that must go in the
// summary body because their line is not part of the diff.
export function buildReview({ review, files, modelLabel, modelId, backend, usage, headSha, ignored, checks, guidelines, packs = [], mode = 'standard' }) {
  const findings = normalizeFindings(review.findings);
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
    } else {
      outside.push(f);
    }
  }

  const counts = SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]).filter(([, n]) => n);
  const tags = [`\`${modelLabel}\``, ...packs.map((p) => `\`+${p}\``), ...(mode !== 'standard' ? [`\`mode=${mode}\``] : [])];
  const lines = [MARKER, `## 🤖 PR Reviewer · ${tags.join(' ')}`, '', review.summary.trim(), ''];
  lines.push(
    counts.length
      ? `**Findings:** ${counts.map(([s, n]) => `${ICON[s]} ${n} ${s}`).join(' · ')}`
      : '**No issues found.** ✅'
  );
  if (review.test_assessment?.trim()) lines.push('', `**Tests:** ${review.test_assessment.trim()}`);
  lines.push(...checksSection(checks));
  if (guidelines?.length) {
    lines.push('', `<sub>Checked against ${guidelines.map((g) => `\`${g.path}\``).join(', ')}</sub>`);
  }
  if (outside.length) {
    lines.push('', '<details open><summary>Findings outside the changed lines</summary>', '');
    for (const f of outside) {
      lines.push(`- ${ICON[f.severity]} **${CATEGORY_LABEL[f.category]}: ${f.title}** — \`${f.path}${Number.isFinite(f.line) ? `:${f.line}` : ''}\``);
      lines.push(`  ${(f.body + mentorBlock(f)).replace(/\n/g, '\n  ')}`);
    }
    lines.push('', '</details>');
  }
  if (mode === 'mentor') lines.push(...studySection(review.study_notes));
  if (ignored?.length) {
    lines.push('', `<sub>Skipped ${ignored.length} ignored file(s): ${ignored.map((f) => `\`${f.path}\``).join(', ')}</sub>`);
  }
  const meta = [`model \`${modelId}\` via ${backend === 'claude' ? 'Claude Code' : 'OpenRouter'}`];
  if (usage?.turns) meta.push(`${usage.turns} turns`);
  if (usage?.costUsd != null) meta.push(`~$${Number(usage.costUsd).toFixed(3)}${backend === 'claude' ? ' API-equivalent' : ''}`);
  meta.push(`commit ${headSha.slice(0, 7)}`);
  lines.push('', `<sub>${meta.join(' · ')} · run again with \`/review model=<name> [+db +ci +docker +security +prod] [mode=mentor] [focus]\`</sub>`);

  return {
    request: { commit_id: headSha, event: 'COMMENT', body: lines.join('\n'), comments: inline },
    inlineCount: inline.length,
    outsideCount: outside.length,
  };
}

// Deterministic table of check results, built from the raw results rather than the model's words.
export function checksSection(checks) {
  if (!checks) return [];
  if (!checks.results.length) return ['', '<sub>No tests or linters detected. Configure them under `checks` in `.github/pr-review.json`.</sub>'];
  const rows = checks.results.map((r) => {
    const icon = r.skipped ? '⏭️' : r.timedOut ? '⏱️' : r.exitCode === 0 ? '✅' : '❌';
    const status = r.skipped ? 'skipped' : r.timedOut ? 'timed out' : r.exitCode === 0 ? 'passed' : `exit ${r.exitCode}`;
    const secs = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : '';
    const t = r.tests;
    const tests = t ? ` · ${t.tests} tests${t.failures + t.errors ? `, ${t.failures + t.errors} failed` : ''}${t.skipped ? `, ${t.skipped} skipped` : ''}` : '';
    const name = `${r.phase === 'setup' ? 'setup' : r.name}${r.pack ? ` <sub>+${r.pack}</sub>` : ''}`;
    return `| ${icon} | ${name} | \`${shortCmd(r.run).replace(/\|/g, '\\|')}\` | ${status}${tests} | ${secs} |`;
  });
  const failed = checks.results.flatMap((r) => r.tests?.failed || []);
  const failedList = failed.length ? ['', '**Failed tests:**', ...failed.map((f) => `- \`${f.test}\`: ${f.message.replace(/\n/g, ' ').slice(0, 200)}`)] : [];
  const anyBad = checks.results.some((r) => !r.skipped && r.exitCode !== 0);
  return ['', `<details${anyBad ? ' open' : ''}><summary>Checks</summary>`, '', '| | Check | Command | Result | Time |', '|---|---|---|---|---|', ...rows, ...failedList, '', '</details>'];
}

// Hides the JDK-selection prefix and long docker invocations in the table.
function shortCmd(run) {
  const s = run.replace(/^if \[ -n "\$\{JAVA_HOME_\d+_X64:-\}" \]; then .*?; fi; /, '');
  return s.length > 90 ? s.slice(0, 87) + '…' : s;
}

export function redactSecrets(request, secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const clean = (s) => list.reduce((acc, sec) => acc.split(sec).join('[REDACTED]'), s);
  request.body = clean(request.body);
  for (const c of request.comments) c.body = clean(c.body);
}
