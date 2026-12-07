import { postCommitStatus } from './commit-status.mjs';

export const API = 'https://api.github.com';
const DEFAULT_RETRY_DELAYS_MS = [250, 750];

function isTransientStatus(status) {
  return Number.isInteger(status) && status >= 500 && status <= 599;
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError';
}

function isRetryableError(err, signal) {
  if (isAbortError(err, signal)) return false;
  if (Number.isInteger(err?.status)) return isTransientStatus(err.status);
  return true;
}

async function sleepWithSignal(ms, signal) {
  if (!ms || ms <= 0) return;
  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createGithubClient({ fetchImpl = fetch, token, statusToken = '', target, prNumber, env = {}, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS }) {
  const headers = {
    Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'jiaze-review-bot',
  };
  async function call(method, url, body, signal = null) {
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const timeout = AbortSignal.timeout(20000);
    const response = await fetchImpl(`${API}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    if (!response.ok) throw Object.assign(new Error(`GitHub API ${method} ${url} failed (HTTP ${response.status})`), { status: response.status });
    return response.json();
  }
  async function callGetWithRetry(url, signal = null) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call('GET', url, undefined, signal);
      } catch (err) {
        if (attempt >= retryDelaysMs.length || !isRetryableError(err, signal)) throw err;
        await sleepWithSignal(retryDelaysMs[attempt], signal);
      }
    }
  }
  const record = (c) => ({ id: String(c.id), source: 'issue', login: c.user?.login ?? null, type: c.user?.type ?? null, body: c.body ?? '' });
  return {
    async getPr({ signal } = {}) {
      const pr = await callGetWithRetry(`/repos/${target}/pulls/${prNumber}`, signal);
      return { state: pr.state, draft: pr.draft === true, head_sha: pr.head?.sha, base_sha: pr.base?.sha, title: pr.title ?? '', body: pr.body ?? '' };
    },
    async getMergeBase(baseSha, headSha) {
      const sha = (await callGetWithRetry(`/repos/${target}/compare/${baseSha}...${headSha}`)).merge_base_commit?.sha;
      if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('GitHub did not return a valid merge-base SHA');
      return sha;
    },
    async getRevisionComparison(from, to) {
      if (![from, to].every((s) => /^[0-9a-f]{40}$/.test(s ?? ''))) throw new Error('invalid revision comparison SHA');
      return callGetWithRetry(`/repos/${target}/compare/${from}...${to}?per_page=1&page=1`);
    },
    async readRecords() {
      const records = [];
      for (let page = 1; page <= 100; page += 1) {
        const comments = await callGetWithRetry(`/repos/${target}/issues/${prNumber}/comments?per_page=100&page=${page}`);
        if (!Array.isArray(comments)) throw new Error('GitHub issue comments response was not an array');
        records.push(...comments.map(record));
        if (comments.length < 100) return records;
      }
      throw new Error('Pull request comment pagination exceeded the safety limit');
    },
    async getComment(id, { signal = null } = {}) {
      return record(await callGetWithRetry(`/repos/${target}/issues/comments/${id}`, signal));
    },
    async createComment(body) { return String((await call('POST', `/repos/${target}/issues/${prNumber}/comments`, { body })).id); },
    async patchComment(id, body, { expectedBody = null, verifyScope = null, signal = null } = {}) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await call('PATCH', `/repos/${target}/issues/comments/${id}`, { body }, signal);
          return;
        } catch (err) {
          if (attempt >= retryDelaysMs.length || !isRetryableError(err, signal)) throw err;
          await sleepWithSignal(retryDelaysMs[attempt], signal);
          const current = await this.getComment(id, { signal });
          if (current.body === body) return;
          if (expectedBody === null) {
            throw new Error(`Refusing to retry PATCH on comment ${id}: missing expected prior body (${err.message})`);
          }
          if (current.body !== expectedBody) {
            throw new Error(`Refusing to retry PATCH on comment ${id}: comment changed concurrently (${err.message})`);
          }
          if (typeof verifyScope === 'function') await verifyScope();
        }
      }
    },
    postStatus(headSha, status) { return postCommitStatus({ env: { ...env, STATUS_TOKEN: statusToken }, fetchImpl, target, headSha, status }); },
  };
}
