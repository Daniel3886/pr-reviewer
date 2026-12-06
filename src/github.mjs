// Minimal GitHub REST + GraphQL client (no dependencies).
import { scrubMentions } from './format.mjs';
import { fitPayload } from './limits.mjs';

export class GitHub {
  constructor(token, apiUrl = 'https://api.github.com') {
    if (!token) throw new Error('No GitHub token available.');
    this.token = token;
    this.apiUrl = apiUrl;
  }

  async request(method, path, { body, accept = 'application/vnd.github+json', raw = false } = {}) {
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pr-reviewer',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      // Nothing the bot writes may @mention anyone (see noMentions), and no body
      // may exceed GitHub's size limit (see fitBody).
      body: body ? JSON.stringify(path === '/graphql' ? body : fitPayload(scrubMentions(body))) : undefined,
    });
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`GitHub ${method} ${path} failed: ${res.status} ${text.slice(0, 500)}`);
      err.status = res.status;
      throw err;
    }
    if (raw) return res.text();
    if (res.status === 204) return null;
    return res.json();
  }

  async paginate(path, maxPages = 20) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  async graphql(query, variables = {}) {
    const data = await this.request('POST', '/graphql', { body: { query, variables } });
    if (data.errors?.length) {
      const err = new Error(`GitHub GraphQL error: ${data.errors.map((e) => e.message).join('; ')}`);
      err.errors = data.errors;
      throw err;
    }
    return data.data;
  }

  // The login this token posts as. Installation tokens (GITHUB_TOKEN) cannot call /user.
  async whoami() {
    try {
      return (await this.request('GET', '/user')).login;
    } catch {
      return 'github-actions[bot]';
    }
  }

  getPull(repo, number) {
    return this.request('GET', `/repos/${repo}/pulls/${number}`);
  }

  getPullDiff(repo, number) {
    return this.request('GET', `/repos/${repo}/pulls/${number}`, { accept: 'application/vnd.github.v3.diff', raw: true });
  }

  compare(repo, base, head) {
    return this.request('GET', `/repos/${repo}/compare/${base}...${head}`);
  }

  compareDiff(repo, base, head) {
    return this.request('GET', `/repos/${repo}/compare/${base}...${head}`, { accept: 'application/vnd.github.v3.diff', raw: true });
  }

  getIssue(repo, number) {
    return this.request('GET', `/repos/${repo}/issues/${number}`);
  }

  listLabels(repo) {
    return this.paginate(`/repos/${repo}/labels`, 3);
  }

  addLabels(repo, number, labels) {
    return this.request('POST', `/repos/${repo}/issues/${number}/labels`, { body: { labels } });
  }

  async getFileAtRef(repo, path, ref) {
    try {
      return await this.request('GET', `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
        accept: 'application/vnd.github.raw+json',
        raw: true,
      });
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  listIssuesByLabel(repo, label) {
    return this.paginate(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`, 3);
  }

  createIssue(repo, issue) {
    return this.request('POST', `/repos/${repo}/issues`, { body: issue });
  }

  updateIssue(repo, number, fields) {
    return this.request('PATCH', `/repos/${repo}/issues/${number}`, { body: fields });
  }

  createLabel(repo, name, color, description) {
    return this.request('POST', `/repos/${repo}/labels`, { body: { name, color, description } });
  }

  createCheckRun(repo, body) {
    return this.request('POST', `/repos/${repo}/check-runs`, { body });
  }

  createStatus(repo, sha, body) {
    return this.request('POST', `/repos/${repo}/statuses/${sha}`, { body });
  }

  listPullFiles(repo, number) {
    return this.paginate(`/repos/${repo}/pulls/${number}/files`, 30);
  }

  getTree(repo, sha) {
    return this.request('GET', `/repos/${repo}/git/trees/${sha}?recursive=1`);
  }

  react(repo, commentId, content) {
    return this.request('POST', `/repos/${repo}/issues/comments/${commentId}/reactions`, { body: { content } }).catch(() => null);
  }

  comment(repo, number, body) {
    return this.request('POST', `/repos/${repo}/issues/${number}/comments`, { body: { body } });
  }

  listIssueComments(repo, number) {
    return this.paginate(`/repos/${repo}/issues/${number}/comments`);
  }

  updateComment(repo, commentId, body) {
    return this.request('PATCH', `/repos/${repo}/issues/comments/${commentId}`, { body: { body } });
  }

  getReviewComment(repo, commentId) {
    return this.request('GET', `/repos/${repo}/pulls/comments/${commentId}`);
  }

  listReviewComments(repo, number) {
    return this.paginate(`/repos/${repo}/pulls/${number}/comments`);
  }

  replyToReviewComment(repo, number, commentId, body) {
    return this.request('POST', `/repos/${repo}/pulls/${number}/comments/${commentId}/replies`, { body: { body } });
  }

  reactReviewComment(repo, commentId, content) {
    return this.request('POST', `/repos/${repo}/pulls/comments/${commentId}/reactions`, { body: { content } }).catch(() => null);
  }

  listReviewCommentsForReview(repo, number, reviewId) {
    return this.paginate(`/repos/${repo}/pulls/${number}/reviews/${reviewId}/comments`);
  }

  createReview(repo, number, review) {
    return this.request('POST', `/repos/${repo}/pulls/${number}/reviews`, { body: review });
  }
}
