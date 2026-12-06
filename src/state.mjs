// The walkthrough comment is the bot's memory for a PR: it is edited in place
// on every run and carries a hidden, base64-encoded JSON state block.
import { fitBody } from './limits.mjs';

export const WALKTHROUGH_MARKER = '<!-- pr-reviewer:walkthrough -->';
const STATE_RE = /<!-- pr-reviewer-state:([A-Za-z0-9+/=]+) -->/;
const STATUS_RE = /<!-- status:start -->[\s\S]*?<!-- status:end -->/;

export function emptyState() {
  return { version: 1, reviewedSha: null, runs: 0, paused: false, findings: [] };
}

export function parseState(body) {
  const m = body?.match(STATE_RE);
  if (!m) return emptyState();
  try {
    return { ...emptyState(), ...JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) };
  } catch {
    return emptyState();
  }
}

// GitHub caps a comment at 65,536 characters. The walkthrough stays well under
// that so mention escaping can't push it over. The state block gets whatever room
// the visible text leaves, but always at least STATE_BUDGET, so a long PR history
// never stops the walkthrough from saving.
export const WALKTHROUGH_BUDGET = 60_000;
export const STATE_BUDGET = 30_000;

const stateBlock = (state) => `<!-- pr-reviewer-state:${Buffer.from(JSON.stringify(state), 'utf8').toString('base64')} -->`;

// Drops stored findings until the state block fits: resolved/closed ones first,
// oldest first, then the oldest open ones. The caller's state is left as is.
export function pruneState(state, budget = STATE_BUDGET) {
  if (stateBlock(state).length <= budget || !state.findings?.length) return state;
  const findings = state.findings;
  const order = [
    ...findings.filter((f) => f.status !== 'open'),
    ...findings.filter((f) => f.status === 'open'),
  ];
  // Binary search for the fewest drops that fit.
  let lo = 1, hi = order.length;
  const keep = (n) => { const gone = new Set(order.slice(0, n)); return { ...state, findings: findings.filter((f) => !gone.has(f)) }; };
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (stateBlock(keep(mid)).length <= budget) hi = mid; else lo = mid + 1;
  }
  return keep(lo);
}

export function embedState(body, state) {
  const text = body.replace(STATE_RE, '').trimEnd();
  const block = stateBlock(pruneState(state, Math.max(STATE_BUDGET, WALKTHROUGH_BUDGET - text.length - 2)));
  const visible = fitBody(text, WALKTHROUGH_BUDGET - block.length - 2);
  return `${visible}\n\n${block}`;
}

export function statusBlock(text) {
  return `<!-- status:start -->\n${text}\n<!-- status:end -->`;
}

// Replaces only the status line of an existing walkthrough, keeping the rest.
export function withStatus(body, text) {
  return STATUS_RE.test(body) ? body.replace(STATUS_RE, statusBlock(text)) : body;
}

// Only trust a walkthrough written by the bot itself: anyone can paste the marker.
export async function findWalkthrough(gh, repo, number, botLogins) {
  const comments = await gh.listIssueComments(repo, number);
  const mine = comments.filter((c) => c.body?.includes(WALKTHROUGH_MARKER) && botLogins.includes(c.user?.login));
  const comment = mine.at(-1) || null;
  return { comment, state: comment ? parseState(comment.body) : emptyState() };
}

export async function upsertWalkthrough(gh, repo, number, comment, body) {
  return comment ? gh.updateComment(repo, comment.id, body) : gh.comment(repo, number, body);
}
