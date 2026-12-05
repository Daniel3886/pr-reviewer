// Minimal GitHub REST client (no dependencies).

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
      body: body ? JSON.stringify(body) : undefined,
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

  getPull(repo, number) {
    return this.request('GET', `/repos/${repo}/pulls/${number}`);
  }

  getPullDiff(repo, number) {
    return this.request('GET', `/repos/${repo}/pulls/${number}`, { accept: 'application/vnd.github.v3.diff', raw: true });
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

  getTree(repo, sha) {
    return this.request('GET', `/repos/${repo}/git/trees/${sha}?recursive=1`);
  }

  react(repo, commentId, content) {
    return this.request('POST', `/repos/${repo}/issues/comments/${commentId}/reactions`, { body: { content } }).catch(() => null);
  }

  comment(repo, number, body) {
    return this.request('POST', `/repos/${repo}/issues/${number}/comments`, { body: { body } });
  }

  createReview(repo, number, review) {
    return this.request('POST', `/repos/${repo}/pulls/${number}/reviews`, { body: review });
  }
}
