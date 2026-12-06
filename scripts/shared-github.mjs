import { postCommitStatus } from './commit-status.mjs';

export const API = 'https://api.github.com';

export function createGithubClient({ fetchImpl = fetch, token, statusToken = '', target, prNumber, env = {} }) {
  const headers = {
    Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'jiaze-review-bot',
  };
  async function call(method, url, body, signal = null) {
    const timeout = AbortSignal.timeout(20000);
    const response = await fetchImpl(`${API}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    if (!response.ok) throw new Error(`GitHub API ${method} ${url} failed (HTTP ${response.status})`);
    return response.json();
  }
  const record = (c) => ({ id: String(c.id), source: 'issue', login: c.user?.login ?? null, type: c.user?.type ?? null, body: c.body ?? '' });
  return {
    async getPr({ signal } = {}) {
      const pr = await call('GET', `/repos/${target}/pulls/${prNumber}`, undefined, signal);
      return { state: pr.state, draft: pr.draft === true, head_sha: pr.head?.sha, base_sha: pr.base?.sha, title: pr.title ?? '', body: pr.body ?? '' };
    },
    async getMergeBase(baseSha, headSha) {
      const sha = (await call('GET', `/repos/${target}/compare/${baseSha}...${headSha}`)).merge_base_commit?.sha;
      if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('GitHub did not return a valid merge-base SHA');
      return sha;
    },
    async getRevisionComparison(from, to) {
      if (![from, to].every((s) => /^[0-9a-f]{40}$/.test(s ?? ''))) throw new Error('invalid revision comparison SHA');
      return call('GET', `/repos/${target}/compare/${from}...${to}?per_page=1&page=1`);
    },
    async readRecords() {
      const records = [];
      for (let page = 1; page <= 100; page += 1) {
        const comments = await call('GET', `/repos/${target}/issues/${prNumber}/comments?per_page=100&page=${page}`);
        if (!Array.isArray(comments)) throw new Error('GitHub issue comments response was not an array');
        records.push(...comments.map(record));
        if (comments.length < 100) return records;
      }
      throw new Error('Pull request comment pagination exceeded the safety limit');
    },
    async getComment(id) { return record(await call('GET', `/repos/${target}/issues/comments/${id}`)); },
    async createComment(body) { return String((await call('POST', `/repos/${target}/issues/${prNumber}/comments`, { body })).id); },
    async patchComment(id, body) { await call('PATCH', `/repos/${target}/issues/comments/${id}`, { body }); },
    postStatus(headSha, status) { return postCommitStatus({ env: { ...env, STATUS_TOKEN: statusToken }, fetchImpl, target, headSha, status }); },
  };
}
