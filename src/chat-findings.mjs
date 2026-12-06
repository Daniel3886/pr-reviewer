// New problems the bot notices while answering in chat (a thread reply or /ask).
// They go through the same steps as review findings: a stable id, a repeat check
// against open findings, an inline thread with its prr marker, and the stored state.
// From there the usual machinery (auto-resolve on push, /fix, block_on_severity,
// resolving by hand) treats them like any other finding.

import { attachCommentIds, dedupe, findingId, openFindings, storeFindings } from './findings.mjs';
import { ICON, buildReview, normalizeFindings, redactSecrets } from './format.mjs';
import { postReview } from './review.mjs';

export const MAX_CHAT_FINDINGS = 3;

export async function trackChatFindings({ gh, repo, number, headSha, state, raw, files, sourceUrl, sourceLabel, secrets = [] }) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const where = sourceUrl ? `[${sourceLabel}](${sourceUrl})` : sourceLabel;
  const withIds = normalizeFindings(raw)
    .slice(0, MAX_CHAT_FINDINGS)
    .map((f) => ({
      ...f,
      id: findingId(f, `${headSha}:chat`),
      source: 'chat',
      body: `${f.body}\n\n<sub>Raised while answering ${where}.</sub>`,
    }));
  const { fresh } = dedupe(withIds, openFindings(state));
  if (!fresh.length) return [];

  const built = buildReview({ findings: fresh, files, headSha });
  built.request.body = built.request.body.replace(
    /\*\*Actionable comments posted: (\d+)\*\*/,
    (_, n) => `**Follow-ups raised in ${where}: ${n} inline**`,
  );
  redactSecrets(built.request, secrets);
  const posted = await postReview(gh, repo, number, built.request);
  if (built.inlineCount) await attachCommentIds(gh, repo, number, posted, built.findings);
  if (!built.findings.some((f) => f.url) && posted?.html_url) {
    for (const f of built.findings) f.url ??= posted.html_url;
  }
  storeFindings(state, built.findings, headSha);
  return built.findings;
}

// Adds a "Tracked N new findings" line to a chat reply, above its model footer.
export function withTrackedLine(body, tracked) {
  if (!tracked.length) return body;
  const items = tracked.map((f) => {
    const label = `${ICON[f.severity] || '🟡'} \`${f.id}\` ${f.title.replace(/\s+/g, ' ').trim()}${Number.isFinite(f.line) ? ` (line ${f.line})` : ''}`;
    return f.url ? `[${label}](${f.url})` : label;
  });
  const line = `**Tracked ${tracked.length} new finding${tracked.length === 1 ? '' : 's'}:** ${items.join(' · ')}`;
  return /\n\n<sub>[^\n]*<\/sub>$/.test(body)
    ? body.replace(/\n\n(<sub>[^\n]*<\/sub>)$/, (_, sub) => `\n\n${line}\n\n${sub}`)
    : `${body}\n\n${line}`;
}
