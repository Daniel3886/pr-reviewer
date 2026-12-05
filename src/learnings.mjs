// Learnings: team conventions the bot picks up from feedback ("we always use
// Instant, never Date") and applies to every later review and chat.
//
// Stored in one bot-authored issue per repo, so maintainers can read and edit
// the list without a commit. A committed .github/pr-review-learnings.md on the
// base branch is read too.

export const LEARNINGS_LABEL = 'pr-reviewer-learnings';
export const LEARNINGS_FILE = '.github/pr-review-learnings.md';
const MARKER = '<!-- pr-reviewer:learnings -->';

const HEADER = `${MARKER}
Rules PR Reviewer has learned from feedback in this repository. Every review and chat reply follows them.

Edit this list to change them, one rule per line starting with \`- \`. Close this issue to drop them all;
a new one is opened with the next learning.
`;

export function parseLearnings(body) {
  return String(body || '')
    .split('\n')
    .filter((l) => /^\s*[-*] /.test(l))
    .map((l) => l.replace(/^\s*[-*] /, '').replace(/\s*_\([^)]*\)_\s*$/, '').trim())
    .filter(Boolean);
}

export async function findLearningsIssue(gh, repo, botLogins) {
  const issues = await gh.listIssuesByLabel(repo, LEARNINGS_LABEL).catch(() => []);
  return issues.find((i) => !i.pull_request && botLogins.includes(i.user?.login) && i.body?.includes(MARKER)) || null;
}

export async function loadLearnings(gh, repo, baseSha, botLogins, budget = 8000) {
  const [issue, file] = await Promise.all([
    findLearningsIssue(gh, repo, botLogins),
    gh.getFileAtRef(repo, LEARNINGS_FILE, baseSha).catch(() => null),
  ]);
  const all = [...parseLearnings(file), ...parseLearnings(issue?.body)];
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

// Returns { added, issue }. Exact (case-insensitive) repeats are not added.
export async function addLearning(gh, repo, botLogins, text, origin) {
  const rule = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!rule) return { added: false, issue: null };
  const line = `- ${rule}${origin ? ` _(${origin})_` : ''}`;
  const issue = await findLearningsIssue(gh, repo, botLogins);
  if (issue) {
    if (parseLearnings(issue.body).some((l) => l.toLowerCase() === rule.toLowerCase())) return { added: false, issue };
    const updated = await gh.updateIssue(repo, issue.number, { body: `${issue.body.trimEnd()}\n${line}\n` });
    return { added: true, issue: updated };
  }
  await gh.createLabel(repo, LEARNINGS_LABEL, '7057ff', 'Rules PR Reviewer learned from feedback').catch(() => {});
  const created = await gh.createIssue(repo, { title: 'PR Reviewer learnings', body: `${HEADER}\n${line}\n`, labels: [LEARNINGS_LABEL] });
  return { added: true, issue: created };
}
