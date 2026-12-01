// Offline, deterministic checks for the round-1 follow-up investigation (#140). No model is called and no live SDK
// behaviour is claimed: what the Claude SDK does with an oversized tool result is observed in the raw round-1 records
// and is NOT reverified by anything in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BATCH_LIMITS, UNIT_LIMIT, applyBatch, claimAttempt, creditedFiles, makeScope, maxReadCalls, nextBatch, parseBatchOutput, planBatches, planFileSegments, readCallsFor,
} from '../scripts/review-engine.mjs';
import { ReadOnlyToolGateway } from '../scripts/tool-gateway.mjs';
import { buildPrompt } from '../scripts/review.mjs';
import { BASE_NOTE, armEnvRound2, contiguousRuns, instrumentedRunner, loadRound2, stopReason, runRound2Arm, segmentChunk, teeQuery, visibleReadsFromTranscript, withBaseNote } from '../benchmark/review-quality/round2.mjs';

const TURNS = 14; // production DEFAULT_LIMITS.maxTurns, frozen in both manifests
const B2_BYTES = 212_958; // the frozen panel.py diff block of the pinned case (benchmark/review-quality/results/audit.json)

// ---- A. what the current scheduler does with an oversized solo diff -----------------------------------------------

test('the production source still contains the two expressions this analysis reasons about', () => {
  const source = fs.readFileSync('scripts/review.mjs', 'utf8');
  assert.ok(source.includes('const maxSegBytes = Math.max(20_000, Math.max(1, turnReads - 1) * BATCH_LIMITS.readChunkBytes);'), 'segment size bound changed: redo the analysis');
  assert.ok(source.includes('const oversized = assigned.length === 1 && !revision && readsOf(assigned[0]) > turnReads;'), 'segmentation predicate changed: redo the analysis');
});

test('a 213 KB solo diff is neither segmented nor shrunk: segmentation needs MORE than 2,000,000 bytes at 14 turns', () => {
  const turnReads = maxReadCalls(TURNS);
  const maxSegBytes = Math.max(20_000, Math.max(1, turnReads - 1) * BATCH_LIMITS.readChunkBytes);
  assert.equal(turnReads, 10);
  assert.equal(maxSegBytes, 1_800_000);
  assert.equal(readCallsFor(B2_BYTES), 2);
  assert.ok(!(readCallsFor(B2_BYTES) > turnReads), 'the oversized predicate is false for the pinned panel diff');
  const chunk = (bytes) => ({ startLine: 1, endLine: Math.ceil(bytes / 50), text: `${'x'.repeat(49)}\n`.repeat(Math.ceil(bytes / 50)), bytes });
  assert.equal(planFileSegments(chunk(B2_BYTES), maxSegBytes).length, 1, 'even if it were segmented, the bound is 1.8 MB, far above the file');
  // The predicate first turns true just above turnReads * readChunkBytes bytes.
  assert.ok(readCallsFor(2_000_000) <= turnReads && readCallsFor(2_000_001) > turnReads);
  assert.equal(planFileSegments(chunk(2_100_000), maxSegBytes).length, 2);
});

test('shrinking never splits a solo oversized file, and repeated no-credit results park it instead of splitting it', () => {
  const file = 'transport/ppms/ui/panel.py';
  const options = { remaining: [file], bytesOf: () => B2_BYTES, readsOf: () => readCallsFor(B2_BYTES), maxReads: maxReadCalls(TURNS) };
  for (let shrink = 0; shrink <= 4; shrink += 1) assert.deepEqual(planBatches({ ...options, shrink }), [[file]], `shrink ${shrink}`);

  const scope = makeScope({ mergeBase: 'a'.repeat(40), files: [file] });
  const noCredit = parseBatchOutput({ findings: [], prior_findings: [], coverage: { complete: false, reviewedPaths: [], unreviewedPaths: [file], note: 'could not read it' } }).value;
  const needsRead = new Map([[file, { key: 'ctx:pr.diff', from: 35270, to: 40264 }]]);
  let state = claimAttempt({ prev: null, repo: 'o/r', prNumber: 1, head: 'b'.repeat(40), scope, now: 1, budget: 12 });
  const assignments = [];
  for (let attempt = 1; attempt <= UNIT_LIMIT; attempt += 1) {
    assignments.push(nextBatch({ ...options, shrink: attempt - 1 }));
    state = applyBatch({ state, assigned: [file], output: noCredit, needsRead, reads: new Map(), now: attempt + 1, scopeFiles: [file] }).state;
    if (attempt < UNIT_LIMIT) state = claimAttempt({ prev: state, repo: 'o/r', prNumber: 1, head: 'b'.repeat(40), scope, now: attempt + 1, budget: 12 });
  }
  assert.ok(assignments.every((a) => a.length === 1 && a[0] === file), 'the same whole file is assigned every time');
  assert.equal(state.unit_failures['0'], UNIT_LIMIT, 'after UNIT_LIMIT accepted no-credit results the file is parked');
  assert.deepEqual(state.reviewed_files, [], 'a parked file is never credited, so the head cannot become READY');
});

// ---- B. gateway-delivered bytes versus model-visible evidence ------------------------------------------------------

function gatewayWith(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const ctx = path.join(root, '.review-context');
  const safe = path.join(root, 'safe');
  fs.mkdirSync(ctx); fs.mkdirSync(safe);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(ctx, name), text);
  const gateway = new ReadOnlyToolGateway({ safeRoot: safe, contextRoot: ctx, cwd: root, ignorePatterns: [], maxCalls: 56, allowedContextFiles: Object.keys(files) });
  return { gateway, ctx, safe, root };
}

test('the gateway logs a whole 1,300-line, ~55 KB Read as delivered (its cap is 2,000 lines and 256 KB), whatever the model-side SDK then does', async () => {
  const text = Array.from({ length: 1300 }, (_, i) => `+    line ${i + 1} ${'y'.repeat(30)}`).join('\n');
  const { gateway, ctx } = gatewayWith({ 'pr.diff': `${text}\n` });
  const result = await gateway.executeRead({ file_path: path.join(ctx, 'pr.diff'), offset: 1, limit: 1300 });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, false);
  assert.ok(result.bytesRead > 50_000 && result.bytesRead < 262_144);
  const read = gateway.history.find((h) => h.toolName === 'Read').read;
  assert.deepEqual([read.from, read.to], [1, 1300], 'the gateway log claims every line was delivered');
});

test('transcript-derived visibility drops spans the SDK replaced by a preview, and credit follows it', async () => {
  const { gateway, ctx, safe } = gatewayWith({ 'pr.diff': Array.from({ length: 1300 }, (_, i) => `l${i + 1}`).join('\n') });
  const call = { file_path: path.join(ctx, 'pr.diff'), offset: 1, limit: 1300 };
  const delivered = await gateway.executeRead(call);
  const gatewayReads = new Map([['ctx:pr.diff', { total: 1300, spans: [[1, 1300]] }]]);

  // Synthetic stand-ins for the two things the tee can see. The offload marker text is invented: this test pins OUR
  // arithmetic (visible = numbered lines literally present), not the SDK's wording or threshold.
  const inline = { calls: new Map([['t1', { name: 'mcp__gateway__Read', input: call }]]), results: [{ id: 't1', bytes: delivered.bytesRead, is_error: false, text: delivered.content }] };
  const offloaded = { calls: new Map([['t1', { name: 'mcp__gateway__Read', input: call }]]), results: [{ id: 't1', bytes: 90, is_error: false, text: '[output too large; saved to a file you cannot open]\n1: l1\n2: l2' }] };
  const need = new Map([['x.py', { key: 'ctx:pr.diff', from: 1, to: 1300 }]]);
  const coverage = { complete: true, reviewed: new Set(['x.py']), unreviewed: new Set() };

  const seen = visibleReadsFromTranscript(inline, { safeRoot: safe, contextRoot: ctx }).reads;
  assert.deepEqual(seen.get('ctx:pr.diff').spans, [[1, 1300]]);
  assert.deepEqual(creditedFiles({ assigned: ['x.py'], coverage, needsRead: need, reads: seen }), ['x.py']);

  const hidden = visibleReadsFromTranscript(offloaded, { safeRoot: safe, contextRoot: ctx }).reads;
  assert.deepEqual(hidden.get('ctx:pr.diff').spans, [[1, 2]]);
  assert.deepEqual(creditedFiles({ assigned: ['x.py'], coverage, needsRead: need, reads: hidden }), [], 'a model claiming review of unseen lines gets no credit');
  assert.deepEqual(creditedFiles({ assigned: ['x.py'], coverage, needsRead: need, reads: gatewayReads }), ['x.py'], 'the gateway log alone WOULD have credited it (the round-1 D/B2 risk)');
});

test('the transcript tee passes every message through unchanged and records only tool traffic', async () => {
  const messages = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__gateway__Grep', input: { pattern: 'x' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'hit' }] }] } },
    { type: 'result', subtype: 'success' },
  ];
  const sink = { calls: new Map(), results: [] };
  const out = [];
  for await (const m of teeQuery(() => (async function* gen() { yield* messages; }()), sink)({})) out.push(m);
  assert.deepEqual(out, messages);
  assert.equal(sink.calls.get('a').name, 'mcp__gateway__Grep');
  assert.equal(sink.results[0].text, 'hit');
});

// ---- C. round-2 manifest and harness invariants --------------------------------------------------------------------

test('round-2 manifest: ceiling, matched arms, no fallback, answer-free instructions, approval gate', async () => {
  const m = loadRound2();
  const arms = Object.keys(m.arms);
  assert.ok(m.workloads.length * arms.length <= m.ceiling.executions && m.ceiling.executions <= 12);
  assert.deepEqual(arms, ['E', 'F', 'G']);
  assert.deepEqual([m.arms.F.model, m.arms.G.model, m.arms.F.provider, m.arms.G.provider], ['sonnet', 'sonnet', 'claude', 'claude']);
  assert.notEqual(m.arms.F.effort, m.arms.G.effort);
  assert.equal(m.limits.maxTurns, 14);
  for (const arm of arms) assert.ok(!('REVIEW_FALLBACK_PROVIDER' in armEnvRound2(arm, m, { PATH: '/bin' })));
  assert.equal(armEnvRound2('E', m, { PATH: '/bin' }).DEEPSEEK_REASONING_EFFORT, 'high');
  const truth = JSON.parse(fs.readFileSync('benchmark/review-quality/ground-truth.json', 'utf8'));
  const known = new Set(truth.defects.map((d) => d.id));
  for (const w of m.workloads) for (const id of w.targets) assert.ok(known.has(id), id);
  const frozen = new Set(JSON.parse(fs.readFileSync('benchmark/review-quality/manifest.json', 'utf8')).batches.flatMap((b) => b.files));
  for (const w of m.workloads) for (const f of w.files ?? [w.segment.file]) assert.ok(frozen.has(f) || w.segment, f);

  // What the model is told: generic sentences only. No defect id, label, path of the answer key or symbol of it.
  const visible = `${BASE_NOTE}\n${JSON.stringify(m.prompt)}`.toLowerCase();
  for (const term of [...truth.leak_terms.filter((t) => t.length > 5 && !/^(transport|ppms|mfli|zurich|later|after\()$/i.test(t)), 'gt-0', 'ground-truth', 'answer']) assert.ok(!BASE_NOTE.toLowerCase().includes(term.toLowerCase()), `base note mentions ${term}`);
  assert.ok(visible.length > 0);

  await assert.rejects(runRound2Arm({ arm: 'E', work: 'nowhere', out: 'nowhere', env: {} }), /approval phrase/);
  await assert.rejects(runRound2Arm({ arm: 'E', work: 'nowhere', out: 'nowhere', env: { BENCHMARK_LIVE: '1' } }), /approval phrase/);
  await assert.rejects(runRound2Arm({ arm: 'E', work: 'nowhere', out: 'nowhere', env: { BENCHMARK_LIVE: '1', BENCHMARK_ROUND2_APPROVAL: 'RUN-24-EXECUTIONS' } }), /approval phrase/);
});

test('the base-version note is one generic insertion into the real production prompt', () => {
  const production = buildPrompt({
    repo: 'o/r', prNumber: 1, head: 'a'.repeat(40), round: 1, pr: { title: 't', body: 'b' }, assigned: ['x.py'], diffText: 'diff', needsRead: new Map(),
    otherFiles: [], pendingBlockers: [], batchNo: 1, maxTurns: 14,
  });
  const noted = withBaseNote(production);
  assert.equal(noted.length, production.length + BASE_NOTE.length + 1);
  assert.equal(noted.replace(`${BASE_NOTE} `, ''), production);
  assert.throws(() => withBaseNote('no snapshot sentence'), /snapshot sentence/);
});

test('a segment keeps its own diff header, is labelled as a segment and never reaches into other files', () => {
  const lines = ['diff --git a/p.py b/p.py', 'new file mode 100644', '--- /dev/null', '+++ b/p.py', '@@ -0,0 +1,6 @@', '+a', '+b', '+c', '+d', '+e', '+f'];
  const chunk = { path: 'p.py', startLine: 100, endLine: 110, text: `${lines.join('\n')}\n`, bytes: 1, status: 'added' };
  const seg = segmentChunk(chunk, 106, 108);
  assert.ok(seg.text.startsWith('diff --git a/p.py b/p.py\nnew file mode 100644'));
  assert.match(seg.text, /\[segment: lines 7-9 of this file's 11-line diff/);
  assert.ok(seg.text.includes('+b\n+c\n+d\n') && !seg.text.includes('+a\n') && !seg.text.includes('+f'));
});

test('the instrumented Claude runner sets the arm effort, tees the transcript and keeps the gateway call log', async () => {
  let seen = null;
  const fakeQuery = ({ options }) => (async function* gen() {
    seen = options;
    yield { type: 'system', subtype: 'init', model: 'claude-test' };
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'mcp__gateway__Read', input: { file_path: '/w/safe-target/a.py' } }] } };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: '[lines=2]\n1: a\n2: b\n[EOF]' }] } };
    yield { type: 'result', subtype: 'success', num_turns: 2, structured_output: { summary: 's', findings: [], prior_findings: [], coverage: { complete: true, reviewedPaths: [], unreviewedPaths: [] } }, total_cost_usd: 0.01, usage: {} };
  }());
  const gateway = { getMcpToolNames: () => ['mcp__gateway__Read'], createMcpServer: () => ({}), history: [{ toolName: 'Read', status: 'success', input: { file_path: 'a.py' }, bytes: 20, truncated: false }] };
  const run = instrumentedRunner({ provider: 'claude', effort: 'high' }, { sdkQuery: fakeQuery });
  const outcome = await run({ prompt: 'p', schema: {}, toolGateway: gateway, cwd: '.', env: { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'x' }, model: 'sonnet', maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 5000 });
  assert.equal(seen.effort, 'high');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.meta.effort, 'high', 'the effective effort is now recorded, unlike in round 1');
  assert.equal(outcome.instrumentation.sink.results.length, 1);
  assert.equal(outcome.instrumentation.gateway_calls[0].tool, 'Read');
});

test('visible lines are contiguous runs: a gap in the middle is never counted as read', () => {
  assert.deepEqual(contiguousRuns([1, 2, 3, 10, 11, 40]), [[1, 3], [10, 11], [40, 40]]);
  const text = '[lines=50]\n1: a\n2: b\n[... omitted ...]\n40: x\n41: y\n[EOF]';
  const sink = { calls: new Map([['t', { name: 'mcp__gateway__Read', input: { file_path: '/w/safe-target/a.py' } }]]), results: [{ id: 't', bytes: text.length, is_error: false, text }] };
  const { reads } = visibleReadsFromTranscript(sink, { safeRoot: '/w/safe-target', contextRoot: '/w/ctx' });
  assert.deepEqual(reads.get('safe:a.py').spans, [[1, 2], [40, 41]]);
  const coverage = { complete: true, reviewed: new Set(['x']), unreviewed: new Set() };
  const need = new Map([['x', { key: 'safe:a.py', from: 1, to: 41 }]]);
  assert.deepEqual(creditedFiles({ assigned: ['x'], coverage, needsRead: need, reads }), [], 'lines 3-39 were never visible');
});

test('a Read result without the gateway footer is a measurement anomaly and stops further Claude executions', () => {
  const mk = (text) => ({ calls: new Map([['t', { name: 'mcp__gateway__Read', input: { file_path: '/w/safe-target/a.py' } }]]), results: [{ id: 't', bytes: text.length, is_error: false, text }] });
  const ok = visibleReadsFromTranscript(mk('[lines=2]\n1: a\n2: b\n[EOF]'), { safeRoot: '/w/safe-target', contextRoot: '/w/ctx' });
  const cut = visibleReadsFromTranscript(mk('[output too large; saved elsewhere]\n1: a\n2: b'), { safeRoot: '/w/safe-target', contextRoot: '/w/ctx' });
  assert.equal(ok.anomalies.length, 0);
  assert.equal(cut.anomalies.length, 1);
  const manifest = loadRound2();
  const base = { nominal: 0, consecutiveInfra: 0, anomalies: 0, provider: 'claude', manifest };
  assert.equal(stopReason(base), null);
  assert.match(stopReason({ ...base, anomalies: 1 }), /measurement defect/);
  assert.equal(stopReason({ ...base, anomalies: 1, provider: 'deepseek' }), null, 'the offload rule concerns Claude only');
  assert.match(stopReason({ ...base, nominal: 1.5 }), /nominal cost/);
  assert.match(stopReason({ ...base, consecutiveInfra: 2 }), /consecutive infrastructure/);
  assert.match(manifest.stop.rules.join(' '), /start threshold, not a hard ceiling/);
});
