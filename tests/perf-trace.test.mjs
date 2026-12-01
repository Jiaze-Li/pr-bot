// The timing experiment harness: isolation from GitHub, the hard execution cap, and the analysis, with no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, capExecutions, compareAnalysis, renderCompareMarkdown, createIsolatedGithub, renderMarkdown } from '../scripts/perf-trace.mjs';

test('the isolated GitHub client reads a pinned snapshot and keeps every write in memory', async () => {
  const github = createIsolatedGithub({ snapshot: { pr: { state: 'open', draft: false, head_sha: 'h', base_sha: 'b', title: 't', body: '' }, mergeBase: 'm' }, botLogin: 'bot[bot]' });
  assert.equal((await github.getPr()).head_sha, 'h');
  assert.equal(await github.getMergeBase(), 'm');
  const id = await github.createComment('state');
  await github.patchComment(id, 'state2');
  await github.postStatus();
  assert.deepEqual((await github.readRecords()).map((r) => [r.login, r.body]), [['bot[bot]', 'state2']]);
  assert.deepEqual(github.writes, ['createComment', 'patchComment', 'postStatus']);
});

test('the execution cap stops real calls after N and never reaches the provider again', async () => {
  let real = 0;
  const provider = { name: 'deepseek', async run() { real += 1; return { ok: false, errorKind: 'timeout', meta: { num_turns: 1 } }; } };
  const seen = [];
  const capped = capExecutions(provider, 3, (e) => seen.push(e));
  const outcomes = [];
  for (let i = 0; i < 6; i += 1) outcomes.push(await capped.wrapped.run({}));
  assert.equal(real, 3);
  assert.equal(capped.started, 3);
  assert.equal(seen.length, 3);
  assert.deepEqual(outcomes.slice(3).map((o) => o.errorKind), ['unavailable', 'unavailable', 'unavailable']);
});

test('analysis separates API, tool and timeout time and reports unknowns instead of guessing', () => {
  const turn = (n, phase, total, extra = {}) => ({ turn: n, phase, request_bytes: 1000 * n, budget_left_ms: 480000, headers_ms: total, body_ms: 0, total_ms: total, http_status: 200, outcome: 'ok', finish_reason: 'stop', input_tokens: 100, output_tokens: 50, reasoning_tokens: 20, tool_calls: 1, tool_ms: 100, ...extra });
  const executions = [
    { index: 1, wall_ms: 10_000, ok: true, error_kind: null, meta: { num_turns: 2, tool_calls: 2, input_tokens: 200, output_tokens: 100, thoughts_tokens: 40, timing: { api_ms: 9000, tool_ms: 200, last_outcome: 'ok', turns: [turn(1, 'explore', 4000), turn(2, 'final', 5000)] } } },
    { index: 2, wall_ms: 480_000, ok: false, error_kind: 'timeout', meta: { num_turns: 1, timing: { api_ms: 480000, tool_ms: 0, last_outcome: 'timeout_before_headers', turns: [turn(1, 'explore', 480000, { outcome: 'timeout_before_headers', headers_ms: null, output_tokens: null, input_tokens: null })] } } },
  ];
  const s = analyze(executions);
  assert.equal(s.model_wall_ms, 490_000);
  assert.equal(s.timeout_ms, 480_000);
  assert.ok(s.timeout_share_pct > 97);
  assert.equal(s.failed_turns.length, 1);
  assert.equal(s.failed_turns[0].outcome, 'timeout_before_headers');
  assert.equal(s.ms_per_output_token, 90);
  assert.equal(s.executions[1].turns, 1);
  assert.match(renderMarkdown(s, { repo: 'o/r', pr: 1, head: 'abcdef012345', executionsStarted: 2, maxExecutions: 3 }), /timeout_before_headers/);
});

test('comparison reports end-to-end, per-batch timing, concurrency, tokens and failures per run', () => {
  const ex = (index, s, e, extra = {}) => ({ index, start_ms: 1000 + s, end_ms: 1000 + e, wall_ms: e - s, ok: true, error_kind: null, meta: { input_tokens: 10, output_tokens: 5, thoughts_tokens: 2 }, ...extra });
  const c = compareAnalysis([
    { label: '1', parallelism: 1, started_at: 1000, end_to_end_ms: 40_000, executions: [ex(1, 0, 10_000), ex(2, 10_000, 20_000), ex(3, 20_000, 30_000), ex(4, 30_000, 40_000)], status: 'IN_PROGRESS', credited_files: 40, findings_added: 2 },
    { label: '2', parallelism: 2, started_at: 1000, end_to_end_ms: 25_000, executions: [ex(1, 0, 10_000), ex(2, 0, 20_000, { ok: false, error_kind: 'timeout' }), ex(3, 10_000, 20_000), ex(4, 20_000, 25_000)], status: 'IN_PROGRESS', credited_files: 30, findings_added: 2 },
  ]);
  assert.equal(c.runs[0].max_concurrency, 1);
  assert.equal(c.runs[1].max_concurrency, 2);
  assert.deepEqual(c.runs[1].error_kinds, { timeout: 1 });
  assert.equal(c.speedup, 1.6);
  assert.equal(c.runs[1].tokens.input, 40);
  assert.match(renderCompareMarkdown(c, { repo: 'o/r', pr: 1, head: 'abcdef012345', executionsStarted: 8, maxExecutions: 16 }), /speedup 1.6x/);
});
