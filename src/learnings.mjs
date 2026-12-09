// Learnings: team conventions the bot picks up from feedback ("we always use
// Instant, never Date") and applies to later reviews and chat.
//
// The bot never opens an issue or commits for them. A learning comes from
// /learn or a chat reply, and the bot records it as a hidden marker in its own
// reply on the PR, so it applies to the rest of that PR straight away. The reply
// gives the line to add to .github/pr-review-learnings.md; once that is on the
// base branch, the rule applies to every PR.

export const LEARNINGS_FILE = '.github/pr-review-learnings.md';
const MARKER_RE = /<!-- pr-reviewer:learning:([A-Za-z0-9+/=]+) -->/g;

// Older versions kept learnings in a bot-opened issue. It is still read, so upgrading
// loses no rules, but nothing creates or edits one any more.
const LEGACY_LABEL = 'pr-reviewer-learnings';
const LEGACY_MARKER = '<!-- pr-reviewer:learnings -->';

export function normalizeRule(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

export function parseLearnings(body) {
  return String(body || '')
    .split('\n')
    .filter((l) => /^\s*[-*] /.test(l))
    .map((l) => l.replace(/^\s*[-*] /, '').replace(/\s*_\([^)]*\)_\s*$/, '').trim())
    .filter(Boolean);
}

const marker = (rule) => `<!-- pr-reviewer:learning:${Buffer.from(rule, 'utf8').toString('base64')} -->`;

// The bot's note when it learns a rule. The marker is what later runs read back.
export function learnedNote(rule) {
  return [
    `Learned for this PR: _${rule}_`,
    '',
    `To keep it for every PR, add this line to \`${LEARNINGS_FILE}\` on the base branch:`,
    '',
    '```markdown',
    `- ${rule}`,
    '```',
    '',
    marker(rule),
  ].join('\n');
}

// Model text goes through this before it is posted, so a PR can't make the bot
// write a marker of its own choosing into its comments.
export function neutralizeMarkers(text) {
  return typeof text === 'string' ? text.replace(/<!--(\s*)pr-reviewer:learning:/gi, '<!--$1pr-reviewer:quoted-learning:') : text;
}

// Rules recorded in the bot's own comments on this PR. Anyone can paste a marker,
// so only comments the bot wrote count.
export function prLearnings(comments, botLogins) {
  const out = [];
  for (const c of comments || []) {
    if (!botLogins.includes(c.user?.login)) continue;
    for (const m of String(c.body || '').matchAll(MARKER_RE)) {
      const rule = normalizeRule(Buffer.from(m[1], 'base64').toString('utf8'));
      if (rule) out.push(rule);
    }
  }
  return out;
}

async function legacyIssueLearnings(gh, repo, botLogins) {
  const issues = await gh.listIssuesByLabel(repo, LEGACY_LABEL);
  const issue = issues.find((i) => !i.pull_request && botLogins.includes(i.user?.login) && i.body?.includes(LEGACY_MARKER));
  return parseLearnings(issue?.body);
}

// One source failing must not drop the others.
const orElse = (fallback, fn) => Promise.resolve().then(fn).catch(() => fallback);

// The committed file first, then a legacy issue, then this PR's learnings. Repeats are
// dropped, and the list stops at `budget` characters.
export async function loadLearnings(gh, repo, baseSha, botLogins, budget = 8000, number = null) {
  const [file, legacy, comments, reviewComments] = await Promise.all([
    orElse(null, () => gh.getFileAtRef(repo, LEARNINGS_FILE, baseSha)),
    orElse([], () => legacyIssueLearnings(gh, repo, botLogins)),
    number ? orElse([], () => gh.listIssueComments(repo, number)) : [],
    number ? orElse([], () => gh.listReviewComments(repo, number)) : [],
  ]);
  const all = [...parseLearnings(file), ...legacy, ...prLearnings([...comments, ...reviewComments], botLogins)];
  const out = [];
  const seen = new Set();
  let used = 0;
  for (const l of all) {
    const key = l.toLowerCase();
    if (seen.has(key) || used + l.length > budget) continue;
    seen.add(key);
    used += l.length;
    out.push(l);
  }
  return out;
}
