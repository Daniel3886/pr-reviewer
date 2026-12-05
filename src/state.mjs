// The walkthrough comment is the bot's memory for a PR: it is edited in place
// on every run and carries a hidden, base64-encoded JSON state block.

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

export function embedState(body, state) {
  const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
  return `${body.replace(STATE_RE, '').trimEnd()}\n\n<!-- pr-reviewer-state:${encoded} -->`;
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
