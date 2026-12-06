import { CATEGORY_LABEL, ICON, checksSection, severityCounts } from './format.mjs';
import { premergeSection } from './premerge.mjs';
import { WALKTHROUGH_MARKER, embedState, statusBlock } from './state.mjs';

const ISSUE_ICON = { addressed: '✅', partial: '🟡', not_addressed: '❌', unclear: '❔' };
const EFFORT = ['', 'trivial', 'simple', 'moderate', 'complex', 'very complex'];

export function inProgressBody({ sha, model }) {
  return [
    WALKTHROUGH_MARKER,
    '## 🤖 PR Reviewer',
    '',
    statusBlock(`> ⏳ **Review in progress** for \`${sha.slice(0, 7)}\` with \`${model}\`…`),
    '',
    '_The walkthrough will appear here when the review finishes._',
  ].join('\n');
}

const OPEN_START = '<!-- open:start -->';
const OPEN_END = '<!-- open:end -->';
const OPEN_RE = /<!-- open:start -->[\s\S]*?<!-- open:end -->/;

// The running totals plus the follow-ups the bot raised in chat. Wrapped in markers so a
// chat reply can redraw just this part of the walkthrough without a full review.
export function openBlock(state) {
  const all = state?.findings || [];
  if (!all.length) return [];
  const open = all.filter((f) => f.status === 'open');
  const closed = all.filter((f) => f.status === 'resolved');
  const oc = severityCounts(open);
  const lines = [OPEN_START, `**Open across all runs:** ${open.length}${oc.length ? ` (${oc.map(([s, n]) => `${ICON[s]} ${n}`).join(' · ')})` : ''} · ✅ ${closed.length} resolved`];
  const chat = all.filter((f) => f.source === 'chat');
  if (chat.length) {
    const n = chat.filter((f) => f.status === 'open').length;
    lines.push('', `<details${n ? ' open' : ''}><summary>💬 Raised in discussion: ${chat.length} (${n} open)</summary>`, '');
    for (const f of chat) {
      const where = `\`${f.path}${Number.isFinite(f.line) ? `:${f.line}` : ''}\``;
      const title = `${CATEGORY_LABEL[f.category] || 'Bug'}: ${oneLine(f.title)}`;
      const link = f.url ? ` · [thread](${f.url})` : '';
      lines.push(f.status === 'open'
        ? `- ${ICON[f.severity] || '🟡'} **${title}** — ${where}${link}`
        : `- ✅ ~~${title}~~ — ${where}${link}`);
    }
    lines.push('', '</details>');
  }
  lines.push(OPEN_END);
  return lines;
}

// Redraws the totals and discussion list in an existing walkthrough body.
export function refreshOpenBlock(body, state) {
  const block = openBlock(state).join('\n');
  if (OPEN_RE.test(body)) return body.replace(OPEN_RE, () => block);
  if (!block) return body;
  // Walkthroughs written before the markers existed: replace the old totals line, or add after "Findings this run".
  const legacy = /^\*\*Open across all runs:\*\*.*$/m;
  if (legacy.test(body)) return body.replace(legacy, () => block);
  const run = /^\*\*Findings this run:\*\*.*$/m;
  if (run.test(body)) return body.replace(run, (m) => `${m}\n${block}`);
  return `${body.trimEnd()}\n\n${block}`;
}

export function renderWalkthrough({ review, findings, modelLabel, modelId, backend, usage, headSha, checks, guidelines, ignored, options, state, statusText, range, resolvedNow = [], duplicates = 0, learnings = [], premerge = null, securityMode = 'auto' }) {
  const w = review.walkthrough || {};
  const o = { changed_files: true, sequence_diagram: false, effort: true, linked_issues: true, suggested_labels: true, ...options };
  const lines = [WALKTHROUGH_MARKER, '## 🤖 PR Reviewer', ''];
  const reviewed = range
    ? `\`${range.from.slice(0, 7)}..${headSha.slice(0, 7)}\` (${range.commits} new commit${range.commits === 1 ? '' : 's'})`
    : `\`${headSha.slice(0, 7)}\``;
  lines.push(statusBlock(statusText || `> ✅ Reviewed ${reviewed} with \`${modelLabel}\``), '');

  lines.push('### Summary', '', review.summary.trim(), '');

  if (o.changed_files && w.changes?.length) {
    lines.push('### Changes', '', '| Files | Summary |', '|---|---|');
    for (const c of w.changes) {
      const files = (c.files || []).map((f) => `\`${f}\``).join('<br>');
      lines.push(`| ${files} | ${oneLine(c.summary)} |`);
    }
    lines.push('');
  }

  const diagram = cleanMermaid(w.sequence_diagram);
  if (o.sequence_diagram && diagram) {
    lines.push('### Sequence diagram', '', '```mermaid', diagram, '```', '');
  }

  if (o.effort && Number.isInteger(w.effort)) {
    const e = Math.min(5, Math.max(1, w.effort));
    lines.push(`**Estimated review effort:** ${'🟦'.repeat(e)}${'⬜'.repeat(5 - e)} ${e}/5 (${EFFORT[e]}) · ${oneLine(w.effort_reason || '')}`, '');
  }

  if (o.linked_issues && w.linked_issues?.length) {
    lines.push('### Linked issues', '', '| Issue | Status | Notes |', '|---|---|---|');
    for (const i of w.linked_issues) lines.push(`| #${i.number} | ${ISSUE_ICON[i.status] || '❔'} ${i.status.replace('_', ' ')} | ${oneLine(i.note)} |`);
    lines.push('');
  }

  lines.push(...premergeSection(premerge));
  lines.push(...securitySection(review.security_review, securityMode));

  if (review.test_assessment?.trim()) lines.push(`**Tests:** ${review.test_assessment.trim()}`, '');

  const counts = severityCounts(findings);
  lines.push(
    counts.length
      ? `**Findings this run:** ${counts.map(([s, n]) => `${ICON[s]} ${n} ${s}`).join(' · ')}`
      : '**Findings this run:** none ✅'
  );
  if (findings.length) {
    const cats = [...new Set(findings.map((f) => CATEGORY_LABEL[f.category]))];
    lines[lines.length - 1] += ` · ${cats.join(', ')}`;
  }

  lines.push(...openBlock(state));
  const notes = [];
  if (resolvedNow.length) notes.push(`✅ ${resolvedNow.length} earlier finding(s) fixed by this push and resolved`);
  if (duplicates) notes.push(`${duplicates} repeat(s) of still-open findings skipped`);
  if (notes.length) lines.push(`<sub>${notes.join(' · ')}</sub>`);

  lines.push(...checksSection(checks));

  const extras = [];
  if (o.suggested_labels && w.suggested_labels?.length) extras.push(`Suggested labels: ${w.suggested_labels.map((l) => `\`${l}\``).join(', ')}`);
  if (guidelines?.length) extras.push(`Checked against ${guidelines.map((g) => `\`${g.path}\``).join(', ')}`);
  if (learnings?.length) extras.push(`Applied ${learnings.length} learning${learnings.length === 1 ? '' : 's'}`);
  if (ignored?.length) extras.push(`Skipped ${ignored.length} ignored file(s)`);
  if (extras.length) lines.push('', `<sub>${extras.join(' · ')}</sub>`);

  const meta = [`model \`${modelId}\` via ${backend === 'claude' ? 'Claude Code' : 'OpenRouter'}`];
  if (usage?.turns) meta.push(`${usage.turns} turns`);
  if (usage?.costUsd != null) meta.push(`~$${Number(usage.costUsd).toFixed(3)}${backend === 'claude' ? ' API-equivalent' : ''}`);
  lines.push('', `<sub>${meta.join(' · ')}</sub>`);
  lines.push('', commandsHelp());

  return embedState(lines.join('\n'), state);
}

export const COMMANDS = [
  ['/review [model=<name>] [focus…]', 'review new commits since the last review (or the whole PR the first time)'],
  ['/review full', 'review the whole PR again'],
  ['/review pause', 'stop automatic reviews on this PR'],
  ['/review resume', 'turn automatic reviews back on'],
  ['/review help', 'show this list'],
  ['/review resolve', 'resolve all of the bot\'s open review threads'],
  ['/ask [model=<name>] <question>', 'ask about the PR; replying in a review thread works too'],
  ['/learn <rule>', 'teach a convention that every later review follows'],
  ['/fix [model=<name>] [ids…]', 'commit fixes for open findings (in a thread: just that one)'],
];

export function commandsHelp() {
  return ['<details><summary>Commands</summary>', '', ...COMMANDS.map(([c, d]) => `- \`${c}\`: ${d}`), '</details>'].join('\n');
}

export function helpText() {
  return ['## 🤖 PR Reviewer commands', '', '| Command | What it does |', '|---|---|', ...COMMANDS.map(([c, d]) => `| \`${c}\` | ${d} |`)].join('\n');
}

const RISK_ICON = { none: '⚪', low: '🔵', medium: '🟡', high: '🟠', critical: '🔴' };

export function securitySection(sec, mode = 'auto') {
  if (mode === 'off' || !sec || !RISK_ICON[sec.risk]) return [];
  if (sec.risk === 'none' && mode !== 'always') return [];
  const risk = sec.risk[0].toUpperCase() + sec.risk.slice(1);
  const out = [`<details><summary><strong>Security architecture risk: ${RISK_ICON[sec.risk]} ${risk}</strong></summary>`, '', String(sec.summary || '').trim(), ''];
  if (sec.concerns?.length) {
    out.push('**Concerns**', '');
    for (const c of sec.concerns) out.push(`- ${ICON[c.severity] || '🟡'} ${c.severity} · _${c.basis}_: ${oneLine(c.text)}`);
    out.push('');
  }
  if (sec.blast_radius?.trim()) out.push(`**Blast radius:** ${oneLine(sec.blast_radius)}`, '');
  if (sec.hardening?.length) {
    out.push('**Hardening**', '', ...sec.hardening.map((h) => `- ${oneLine(h)}`), '');
  }
  out.push('</details>', '');
  return out;
}

export function cleanMermaid(src) {
  if (!src || typeof src !== 'string') return '';
  const s = src.replace(/^```(?:mermaid)?\s*/i, '').replace(/```\s*$/, '').trim();
  return /^sequenceDiagram\b/.test(s) ? s : '';
}

function oneLine(s) {
  return String(s ?? '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
}
