import test from 'node:test';
import assert from 'node:assert/strict';
import { API, createGithubClient } from '../scripts/shared-github.mjs';

const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

test('safe GET retries transient 5xx up to bounded limit and succeeds', async () => {
  let calls = 0;
  const client = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(url, `${API}/repos/owner/repo/pulls/1`);
      if (calls < 3) return jsonRes({ message: 'bad gateway' }, 502);
      return jsonRes({ state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) }, title: 'T', body: 'B' });
    },
  });
  const pr = await client.getPr();
  assert.equal(pr.state, 'open');
  assert.equal(calls, 3);
});

test('safe GET stops on retry exhaustion, permanent 4xx, and caller abort', async () => {
  let exhaustedCalls = 0;
  const exhausted = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async () => { exhaustedCalls += 1; return jsonRes({ message: 'unavailable' }, 503); },
  });
  await assert.rejects(() => exhausted.getPr(), /HTTP 503/);
  assert.equal(exhaustedCalls, 3);

  let permCalls = 0;
  const perm = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async () => { permCalls += 1; return jsonRes({ message: 'not found' }, 404); },
  });
  await assert.rejects(() => perm.getPr(), /HTTP 404/);
  assert.equal(permCalls, 1);

  const ac = new AbortController();
  ac.abort();
  let abortCalls = 0;
  const aborted = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async () => { abortCalls += 1; return jsonRes({}); },
  });
  await assert.rejects(() => aborted.getPr({ signal: ac.signal }), { name: 'AbortError' });
  assert.equal(abortCalls, 0);
});

test('PATCH readback: treats already-committed 502 as success without a second write', async () => {
  let patchCalls = 0;
  let getCalls = 0;
  const client = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'PATCH') {
        patchCalls += 1;
        return jsonRes({ message: 'bad gateway' }, 502);
      }
      if (method === 'GET' && url.endsWith('/issues/comments/10')) {
        getCalls += 1;
        return jsonRes({ id: 10, user: { login: 'bot', type: 'Bot' }, body: 'new-body' });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    },
  });
  await client.patchComment('10', 'new-body', { expectedBody: 'old-body' });
  assert.equal(patchCalls, 1);
  assert.equal(getCalls, 1);
});

test('PATCH readback: retries unchanged prior body within valid scope, refuses changed comment, moved scope, or missing expectedBody', async () => {
  // 1. Unchanged prior body -> retries and succeeds
  let stored = 'old-body';
  let p1 = 0;
  const okClient = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'PATCH') {
        p1 += 1;
        if (p1 === 1) return jsonRes({}, 504);
        stored = JSON.parse(init.body).body;
        return jsonRes({ id: 10, body: stored });
      }
      if (method === 'GET' && url.endsWith('/issues/comments/10')) return jsonRes({ id: 10, body: stored });
      throw new Error(`Unexpected ${method} ${url}`);
    },
  });
  await okClient.patchComment('10', 'new-body', { expectedBody: 'old-body', verifyScope: async () => {} });
  assert.equal(p1, 2);
  assert.equal(stored, 'new-body');

  // 2. Comment changed concurrently -> refuses overwrite
  let p2 = 0;
  const changedClient = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'PATCH') { p2 += 1; return jsonRes({}, 502); }
      return jsonRes({ id: 10, body: 'other-run-body' });
    },
  });
  await assert.rejects(() => changedClient.patchComment('10', 'new-body', { expectedBody: 'old-body' }), /comment changed concurrently/);
  assert.equal(p2, 1);

  // 3. Scope moved -> refuses retry
  let p3 = 0;
  const movedClient = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'PATCH') { p3 += 1; return jsonRes({}, 502); }
      return jsonRes({ id: 10, body: 'old-body' });
    },
  });
  await assert.rejects(() => movedClient.patchComment('10', 'new-body', {
    expectedBody: 'old-body',
    verifyScope: async () => { throw new Error('HEAD moved'); },
  }), /HEAD moved/);
  assert.equal(p3, 1);

  // 4. Missing expectedBody -> refuses blind retry
  let p4 = 0;
  const blindClient = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'PATCH') { p4 += 1; return jsonRes({}, 502); }
      return jsonRes({ id: 10, body: 'old-body' });
    },
  });
  await assert.rejects(() => blindClient.patchComment('10', 'new-body'), /missing expected prior body/);
  assert.equal(p4, 1);
});

test('POST createComment is never blindly retried on 502', async () => {
  let postCommentCalls = 0;
  const client = createGithubClient({
    target: 'owner/repo', prNumber: 1, token: 'tok', statusToken: 'tok', retryDelaysMs: [0, 0],
    fetchImpl: async (url) => {
      if (url.includes('/issues/1/comments')) { postCommentCalls += 1; return jsonRes({}, 502); }
      throw new Error(`Unexpected ${url}`);
    },
  });
  await assert.rejects(() => client.createComment('hello'), /HTTP 502/);
  assert.equal(postCommentCalls, 1);
});
