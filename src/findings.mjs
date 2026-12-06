// Finding identity across runs: stable ids, duplicate detection, and keeping
// the stored findings in sync with GitHub review threads.

import { createHash } from 'node:crypto';

const MAX_STORED = 200;

export function findingId(f, salt = '') {
  const key = `${f.path}|${normalizeTitle(f.title)}|${salt}`;
  return 'f' + createHash('sha1').update(key).digest('hex').slice(0, 8);
}

function normalizeTitle(t) {
  return String(t || '').toLowerCase().replace(/[`'"*_]/g, '').replace(/\s+/g, ' ').trim();
}

function words(t) {
  return new Set(normalizeTitle(t).split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

export function titleSimilarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

// Same file, nearby line, and a similar title: the model is repeating itself.
export function isDuplicate(f, old) {
  if (f.path !== old.path) return false;
  const near = Number.isFinite(f.line) && Number.isFinite(old.line) && Math.abs(f.line - old.line) <= 5;
  const sim = titleSimilarity(f.title, old.title);
  return (near && sim >= 0.4) || sim >= 0.8;
}

export function dedupe(findings, open) {
  const fresh = [];
  const duplicates = [];
  for (const f of findings) {
    const dup = open.find((o) => isDuplicate(f, o)) || fresh.find((o) => isDuplicate(f, o));
    (dup ? duplicates : fresh).push(f);
  }
  return { fresh, duplicates };
}

// Copies the review-comment id (and link) onto each posted finding, matched by its prr marker.
export async function attachCommentIds(gh, repo, number, posted, findings) {
  if (!posted?.id) return;
  const comments = await gh.listReviewCommentsForReview(repo, number, posted.id).catch(() => []);
  for (const c of comments) {
    const id = c.body?.match(/<!-- prr:(f[0-9a-f]{8}) -->/)?.[1];
    const f = findings.find((x) => x.id === id);
    if (f) {
      f.commentId = c.id;
      if (c.html_url) f.url = c.html_url;
    }
  }
}

// Another job (a review, a chat reply) may have saved the walkthrough state while this one
// ran. Folds `other` into `target`: findings target doesn't know yet are added, and a
// finding other has resolved stays resolved. Returns target.
export function mergeFindings(target, other) {
  const byId = new Map((target.findings || []).map((f) => [f.id, f]));
  for (const f of other?.findings || []) {
    const mine = byId.get(f.id);
    if (!mine) byId.set(f.id, { ...f });
    else if (mine.status === 'open' && f.status === 'resolved') Object.assign(mine, { status: 'resolved', resolvedBy: f.resolvedBy, resolvedSha: f.resolvedSha });
  }
  target.findings = [...byId.values()].slice(-MAX_STORED);
  return target;
}

export function openFindings(state) {
  return (state?.findings || []).filter((f) => f.status === 'open');
}

export function storeFindings(state, fresh, sha) {
  const added = fresh.map((f) => ({
    id: f.id, path: f.path, line: f.line, title: f.title, severity: f.severity, category: f.category,
    status: 'open', commentId: f.commentId ?? null, sha,
    ...(f.source ? { source: f.source } : {}), ...(f.url ? { url: f.url } : {}),
  }));
  state.findings = [...(state.findings || []), ...added].slice(-MAX_STORED);
  return state;
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:100, after:$after){ pageInfo{ hasNextPage endCursor }
      nodes{ id isResolved isOutdated comments(first:1){ nodes{ databaseId body author{ login } } } } } } } }`;

// Map of root review-comment id -> { threadId, isResolved, isOutdated }.
export async function loadThreads(gh, repo, number) {
  const [owner, name] = repo.split('/');
  const map = new Map();
  let after = null;
  for (let i = 0; i < 10; i++) {
    const data = await gh.graphql(THREADS_QUERY, { owner, name, number, after });
    const page = data.repository.pullRequest.reviewThreads;
    for (const t of page.nodes) {
      const root = t.comments.nodes[0];
      if (root?.databaseId) {
        map.set(root.databaseId, {
          threadId: t.id, isResolved: t.isResolved, isOutdated: t.isOutdated,
          author: root.author?.login, hasMarker: !!root.body?.includes('<!-- prr'),
        });
      }
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return map;
}

// A thread someone resolved by hand closes its finding too.
export function syncResolvedByHumans(state, threads) {
  let n = 0;
  for (const f of openFindings(state)) {
    if (f.commentId && threads.get(f.commentId)?.isResolved) {
      f.status = 'resolved';
      f.resolvedBy = 'human';
      n++;
    }
  }
  return n;
}

export async function resolveThread(gh, threadId) {
  await gh.graphql('mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ id } } }', { id: threadId });
}

// Marks findings resolved; replies in and resolves their threads.
export async function resolveFindings({ gh, repo, number, state, resolutions, threads, sha }) {
  const byId = new Map(openFindings(state).map((f) => [f.id, f]));
  const done = [];
  for (const { id, reason } of resolutions) {
    const f = byId.get(id);
    if (!f) continue;
    f.status = 'resolved';
    f.resolvedBy = 'bot';
    f.resolvedSha = sha;
    done.push(f);
    const t = f.commentId ? threads?.get(f.commentId) : null;
    if (!t || t.isResolved) continue;
    await gh.replyToReviewComment(repo, number, f.commentId, `✅ Addressed in \`${sha.slice(0, 7)}\`${reason ? `: ${reason}` : '.'}`).catch(() => {});
    await resolveThread(gh, t.threadId).catch(() => {});
  }
  return done;
}

// GraphQL reports GitHub Actions as "github-actions"; REST as "github-actions[bot]".
function sameLogin(a, b) {
  return String(a).replace(/\[bot\]$/, '') === String(b).replace(/\[bot\]$/, '');
}

// /review resolve: close every open thread the bot started.
export async function resolveAllThreads({ gh, repo, number, state, botLogins }) {
  const threads = await loadThreads(gh, repo, number);
  let n = 0;
  for (const t of threads.values()) {
    if (t.isResolved || !t.hasMarker || !botLogins.some((b) => sameLogin(b, t.author))) continue;
    await resolveThread(gh, t.threadId);
    n++;
  }
  for (const f of openFindings(state)) {
    f.status = 'resolved';
    f.resolvedBy = 'command';
  }
  return n;
}
