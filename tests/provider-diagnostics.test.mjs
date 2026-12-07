import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeepSeek, schemaInstruction } from '../scripts/deepseek-provider.mjs';
import { runGemini } from '../scripts/gemini-provider.mjs';
import { finishReviewText } from '../scripts/provider-common.mjs';
import { LITE_RESULT_SCHEMA, computeAssignmentRef, evaluateExecution } from '../scripts/review-lite-output.mjs';
import { runLiteReview } from '../scripts/review-lite.mjs';
import { ReadOnlyToolGateway } from '../scripts/tool-gateway.mjs';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const BASE = '3'.repeat(40);
const OK = { findings: [], prior_findings: [], complete: true };
const RETIRED = /coverage|reviewedPaths|unreviewedPaths|revision_impact/i;
const dsEnv = { DEEPSEEK_API_KEY: 'ds-key' };

const gateway = () => ({
  getToolDeclarations: () => ReadOnlyToolGateway.getToolDeclarations(),
  runExclusive: (fn) => fn(),
  executeTool: async () => ({ ok: true, content: 'SECRET-TOOL-CONTENT' }),
});
const response = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => String(body) });
const reply = (content, { finish = 'stop', toolCalls = null, usage, model = 'deepseek-flash' } = {}) => response({
  model, usage,
  choices: [{ finish_reason: toolCalls ? 'tool_calls' : finish, message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content), ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
});
const READ = [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.js"}' } }];
const scripted = (steps) => {
  const calls = [];
  const fn = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    const step = steps.shift();
    if (!step) throw new Error('unexpected extra provider request');
    return typeof step === 'function' ? step(init) : step;
  };
  fn.calls = calls;
  return fn;
};
// Everything the host tells DeepSeek about the output shape: the system prompt and each tool-disabled instruction.
const hostInstructions = (calls) => calls.flatMap((body) => [body.messages[0].content, ...(body.tool_choice === 'none' ? [body.messages.at(-1).content] : [])]);
const ds = (fetchImpl, extra = {}) => runDeepSeek({ prompt: 'p', schema: LITE_RESULT_SCHEMA, toolGateway: gateway(), env: dsEnv, fetchImpl, ...extra });

const blocker = { id: 'F001', path: 'a.js', title: 'Old defect', failure_path: 'x breaks y' };
const assigned = [{ id: 'F001', ref: computeAssignmentRef(blocker, H1) }];
const INCOMPLETE = { findings: [], prior_findings: [{ ...assigned[0], verification: 'UNVERIFIED', note: 'not reached' }], complete: false, not_examined: ['b.js'] };

test('the retired example shape is rejected; the current example passes adapter and host validation', async () => {
  const old = { findings: [], coverage: { complete: true, reviewedPaths: [], unreviewedPaths: [] } };
  const rejected = await finishReviewText({ initialText: JSON.stringify(old), schema: LITE_RESULT_SCHEMA, canRequest: () => true, request: () => assert.fail('no repair request') });
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.codes.sort(), ['forbidden_legacy_field', 'missing_required_field']);

  const text = schemaInstruction(LITE_RESULT_SCHEMA);
  assert.doesNotMatch(text, RETIRED);
  const lines = text.split('\n');
  const example = lines[lines.findIndex((l) => l.startsWith('Illustrative JSON shape only')) + 1];
  const accepted = await finishReviewText({ initialText: example, schema: LITE_RESULT_SCHEMA, canRequest: () => false, request: () => assert.fail('no request') });
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: accepted.structured }, assignedPaths: ['src/example.js'] }).usable, true);
});

test('voluntary, forced, truncation-recovery and missing-findings finalization ask only for the current shape', async () => {
  const cases = {
    voluntary: [[reply(INCOMPLETE)], 14],
    forced: [[reply('', { toolCalls: READ }), reply(INCOMPLETE)], 3],
    recovery: [[reply('{"findings":', { finish: 'length' }), reply(INCOMPLETE)], 14],
    missingFindings: [[reply({ prior_findings: INCOMPLETE.prior_findings, complete: false, not_examined: ['b.js'] }), reply({ findings: [] })], 14],
  };
  for (const [name, [steps, maxTurns]] of Object.entries(cases)) {
    const fetchImpl = scripted(steps);
    const outcome = await ds(fetchImpl, { maxTurns });
    assert.equal(outcome.ok, true, `${name}: ${outcome.error}`);
    for (const text of hostInstructions(fetchImpl.calls)) assert.doesNotMatch(text, RETIRED, name);
    const ev = evaluateExecution({ outcome, assignedPaths: ['a.js', 'b.js'], assignedBlockers: assigned });
    // A recovered truncated answer stays unusable, as before.
    assert.equal(ev.usable, name !== 'recovery', `${name}: ${ev.reason}`);
  }
});

test('Gemini forced finalization uses the same current rules', async () => {
  const gm = (parts) => response({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }] });
  const fetchImpl = scripted([gm([{ functionCall: { name: 'Read', args: { file_path: 'a.js' } } }]), gm([{ text: JSON.stringify(INCOMPLETE) }])]);
  const outcome = await runGemini({ prompt: 'p', schema: LITE_RESULT_SCHEMA, toolGateway: gateway(), env: { GEMINI_API_KEY: 'g' }, fetchImpl, maxTurns: 3 });
  assert.equal(outcome.ok, true, outcome.error);
  const instruction = fetchImpl.calls.at(-1).contents.at(-1).parts.at(-1).text;
  assert.match(instruction, /prior_findings.*not_examined/s);
  assert.doesNotMatch(instruction, RETIRED);
});

const diff = 'diff --git a/a.js b/a.js\nindex 1111111..2222222 100644\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+1\n';

async function review({ primary, fallback = () => ds(scripted([reply(OK)])), repair, getPr, scopePollMs = 0 }) {
  const pr = { state: 'open', draft: false, head_sha: H1, base_sha: BASE, title: 'T', body: 'B' };
  let comments = [];
  const lines = [];
  const executions = [];
  const result = await runLiteReview({
    env: { TARGET_REPO: 'owner/repo', PR_NUMBER: '1', GITHUB_RUN_ID: '1' },
    github: {
      getPr: getPr ? () => getPr(pr) : async () => pr, getMergeBase: async () => BASE, readRecords: async () => comments,
      createComment: async (body) => { comments = [{ id: '9', type: 'Bot', login: 'jiaze-claude-review-bot[bot]', body }]; return '9'; },
      patchComment: async (_id, body) => { comments = [{ ...comments[0], body }]; }, postStatus: async () => {},
    },
    provider: {
      limits: { maxTurns: 14 }, name: 'deepseek', fallbackName: 'gemini', canFallback: true,
      run: ({ fallback: isFallback, signal }) => { executions.push('run'); return (isFallback ? fallback : primary)(signal); },
      ...(repair ? { repair: () => { executions.push('repair'); return repair(); } } : {}),
    },
    scopePollMs, log: (line) => { if (line.startsWith('lite_execution ')) lines.push(line); },
    loadCtx: () => ({ changedFiles: ['a.js'], diffText: diff, ignoreText: '' }),
  });
  const logs = lines.map((l) => JSON.parse(l.slice('lite_execution '.length)));
  assert.equal(logs.length, executions.length, 'one line per execution, no extra executions');
  const warnings = (result.state?.execution.warnings ?? []).map((w) => w.code);
  return { logs, lines, warnings, result };
}

test('success logs usage, estimated cost, models and timing; missing usage stays null', async () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
  const priced = await review({ primary: () => ds(scripted([reply(OK, { usage })]), { env: { ...dsEnv, DEEPSEEK_INPUT_PRICE_PER_MTOK: '1', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '2' } }) });
  const [line] = priced.logs;
  assert.equal(line.outcome, 'accepted');
  assert.equal(line.input_tokens, 1000);
  assert.equal(line.cost_source, 'configured-prices');
  assert.ok(line.cost_usd_nominal > 0);
  assert.equal(line.resolved_model, 'deepseek-flash');
  assert.equal(line.timing.requests, 1);
  assert.equal(line.timing.slowest_phase, 'explore');

  const bare = await review({ primary: () => ds(scripted([reply(OK)])) });
  assert.equal(bare.logs[0].input_tokens, null);
  assert.equal(bare.logs[0].cost_usd_nominal, null);
});

test('adapter malformed, unavailable, timeout and wall-time outcomes are told apart', async () => {
  const legacy = await review({ primary: () => ds(scripted([reply({ ...OK, coverage: {} })])) });
  assert.deepEqual([legacy.logs[0].outcome, legacy.logs[0].error_kind, legacy.logs[0].rejection_codes], ['adapter_failed', 'malformed', ['forbidden_legacy_field']]);
  assert.deepEqual([legacy.logs[1].fallback, legacy.logs[1].outcome], [true, 'accepted']);

  const truncated = await review({ primary: () => ds(scripted([reply('{', { finish: 'length' }), reply('{', { finish: 'length' })])) });
  assert.deepEqual(truncated.logs[0].rejection_codes, ['truncated']);

  const quota = await review({ primary: () => ds(scripted([response('SECRET-BODY', 402)])) });
  assert.deepEqual([quota.logs[0].error_kind, quota.logs[0].http_status, quota.logs[0].timing.last_outcome], ['unavailable', 402, 'http_402']);

  const slow = await review({ primary: () => ds(scripted([() => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }])) });
  assert.deepEqual([slow.logs[0].error_kind, slow.logs[0].cancel_reason, slow.logs[0].outcome], ['timeout', null, 'adapter_failed']);
  assert.ok(slow.warnings.includes('timeout'));

  const late = await review({ primary: async () => ({ ok: true, errorKind: 'none', structured: OK, meta: { exploration_stop_reason: 'wall_time' } }) });
  assert.deepEqual([late.logs[0].ok, late.logs[0].usable, late.logs[0].outcome], [true, false, 'wall_time_discarded']);
});

test('host rejection is logged and falls back without extra repair execution', async () => {
  const missingNotExamined = { findings: [], prior_findings: [], complete: false, not_examined: [] };
  const finding = { severity: 'P3', title: 't', path: 'a.js', failure_path: 'f' };
  let repairCalled = false;
  const { logs } = await review({
    primary: async () => ({ ok: true, errorKind: 'none', structured: { ...missingNotExamined, findings: [finding] }, meta: {} }),
    repair: async () => { repairCalled = true; return { ok: true, errorKind: 'none', structured: OK, meta: {} }; },
  });
  assert.equal(repairCalled, false);
  assert.deepEqual(logs.map((l) => [l.phase, l.fallback, l.outcome, l.rejection_codes]), [
    ['review', false, 'host_rejected', ['missing_not_examined']],
    ['review', true, 'accepted', []],
  ]);
});

test('a run cancelled by a new HEAD is logged as cancelled and not warned as a timeout', async () => {
  let reads = 0;
  const hang = (init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' }))));
  const { logs, warnings, result } = await review({
    primary: (signal) => ds(scripted([hang]), { signal }),
    scopePollMs: 5,
    getPr: async (pr) => { reads += 1; return reads > 1 ? { ...pr, head_sha: H2 } : pr; },
  });
  assert.equal(result.state.stop_code, 'scope_changed');
  assert.deepEqual(logs.map((l) => [l.outcome, l.error_kind, l.cancel_reason]), [['cancelled', 'cancelled', 'head_changed']]);
  assert.ok(!warnings.includes('timeout'));
});

test('logs never carry model, tool, provider-error or other untrusted text', async () => {
  const hostile = 'SECRET-TEXT ghp_token';
  const runs = [
    () => ds(scripted([reply('', { toolCalls: READ }), reply({ ...OK, [hostile]: hostile }, { model: hostile })])),
    () => ds(scripted([response(hostile, 500)])),
    () => ds(scripted([() => { throw new Error(hostile); }])),
    async () => ({ ok: true, errorKind: 'none', structured: { ...OK, prior_findings: [{ id: hostile, ref: hostile, verification: 'FIXED', note: hostile }] }, meta: {} }),
    async () => ({ ok: false, errorKind: hostile, error: hostile, meta: { exploration_stop_reason: hostile, requested_model: hostile, cost_source: hostile, rejection_codes: [hostile], http_status: hostile, timing: { last_outcome: hostile, turns: [] } } }),
  ];
  for (const primary of runs) {
    const { lines } = await review({ primary });
    for (const line of lines) {
      assert.doesNotMatch(line, /SECRET|ghp_|ds-key/);
      assert.ok(line.length < 1500);
    }
  }
});
