// Offline checks for the isolated review-quality benchmark. No model is ever called here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyRevisedPrompt, ANCHOR, REVISION, promptFor } from '../benchmark/review-quality/prompt-variant.mjs';
import { armEnv, loadManifest, runArm } from '../benchmark/review-quality/run-benchmark.mjs';
import { blind, score } from '../benchmark/review-quality/score.mjs';
import { buildPrompt } from '../scripts/review.mjs';

const dir = path.resolve('benchmark/review-quality');
const manifest = loadManifest();
const truth = JSON.parse(fs.readFileSync(path.join(dir, 'ground-truth.json'), 'utf8'));

const sample = () => buildPrompt({
  repo: 'o/r', prNumber: 1, head: 'a'.repeat(40), round: 1, pr: { title: 't', body: 'b' }, assigned: ['x.py'], diffText: 'diff', needsRead: new Map(),
  otherFiles: [], pendingBlockers: [], batchNo: 1, maxTurns: 14,
});

test('revised prompt is one concise insertion into the real production prompt', () => {
  const production = sample();
  const revised = applyRevisedPrompt(production);
  assert.equal(revised.length, production.length + REVISION.length + 1);
  assert.equal(revised.replace(` ${REVISION}`, ''), production);
  assert.equal(promptFor('production', production), production);
  assert.throws(() => applyRevisedPrompt('no anchor here'), /anchor/);
  assert.throws(() => applyRevisedPrompt(`${ANCHOR} ${ANCHOR}`), /anchor/);
});

test('revised prompt text carries no answer-key or case-specific terms', () => {
  const lower = REVISION.toLowerCase();
  for (const term of truth.leak_terms) assert.ok(!lower.includes(term.toLowerCase()), `revision mentions ${term}`);
  for (const defect of truth.defects) {
    for (const piece of [defect.path.split('/').pop(), ...defect.title.split(/\W+/).filter((w) => w.length > 9)]) {
      assert.ok(!lower.includes(piece.toLowerCase()), `revision mentions ${piece}`);
    }
  }
});

test('manifest: 2x2 arms, matched workload, hard cap, no fallback', () => {
  assert.deepEqual(Object.keys(manifest.arms), ['A', 'B', 'C', 'D']);
  const combos = new Set(Object.values(manifest.arms).map((a) => `${a.provider}/${a.prompt}`));
  assert.equal(combos.size, 4);
  assert.ok(manifest.batches.length <= manifest.max_executions_per_arm && manifest.max_executions_per_arm * 4 <= 24);
  const files = manifest.batches.flatMap((b) => b.files);
  assert.equal(new Set(files).size, files.length);
  for (const spec of Object.values(manifest.arms)) assert.ok(['deepseek', 'claude'].includes(spec.provider));
  for (const arm of Object.keys(manifest.arms)) assert.ok(!('REVIEW_FALLBACK_PROVIDER' in armEnv(arm, manifest, { PATH: '/bin' })));
});

test('ground truth: frozen, eligible defects live in sampled batches', () => {
  assert.equal(truth.frozen_before_runs, true);
  const batchIds = new Set(manifest.batches.map((b) => b.id));
  for (const id of truth.denominator.primary_eligible) {
    const defect = truth.defects.find((d) => d.id === id);
    assert.ok(defect?.primary && defect.batches.length && defect.batches.every((b) => batchIds.has(b)), id);
  }
});

test('arm environments isolate credentials and never read production limits or provider variables', () => {
  const source = { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'claude-secret', OPENCODE_GO_API_KEY: 'go-secret', DEEPSEEK_API_KEY: 'ds', GEMINI_API_KEY: 'gm', REVIEW_PROVIDER: 'gemini', REVIEW_MAX_TURNS: '99' };
  const claude = armEnv('B', manifest, source); const deepseek = armEnv('A', manifest, source);
  assert.equal(claude.REVIEW_PROVIDER, 'claude'); assert.equal(deepseek.REVIEW_PROVIDER, 'deepseek');
  assert.equal(claude.OPENCODE_GO_API_KEY, undefined); assert.equal(deepseek.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(deepseek.DEEPSEEK_API_KEY, undefined); assert.equal(deepseek.GEMINI_API_KEY, undefined);
  assert.equal(deepseek.REVIEW_MAX_TURNS, String(manifest.limits.maxTurns));
  assert.match(deepseek.DEEPSEEK_BASE_URL, /opencode\.ai/);
});

test('live execution requires explicit opt-in', async () => {
  await assert.rejects(runArm({ arm: 'A', work: 'nowhere', out: 'nowhere', env: {} }), /BENCHMARK_LIVE=1/);
});

test('workflow is manual, confirmation-gated and has no PR or push trigger', () => {
  const text = fs.readFileSync('.github/workflows/provider-live.yml', 'utf8');
  assert.match(text, /^on:\n  workflow_dispatch:/m); assert.match(text, /verify:\n    if: inputs.confirm == ''/);
  assert.doesNotMatch(text, /pull_request|push:|schedule:/);
  assert.doesNotMatch(text, /RUN-24-EXECUTIONS/, 'the round-1 job is retired and must not be rerunnable');
  assert.match(text, /inputs\.confirm == 'RUN-ROUND2-12-EXECUTIONS'/);
  assert.match(text, /rm -f benchmark\/review-quality\/ground-truth\.json benchmark\/review-quality\/ground-truth-locators\.json/);
});

test('blinding hides arm identity and scoring follows root-cause adjudication', () => {
  const finding = (title) => ({ severity: 'P2', title, path: 'p', failure_path: 'f' });
  const row = (arm, batch, findings) => ({ arm, batch, ok: true, parse_ok: true, structured: { findings } });
  const results = [row('A', 'B1', [finding('one'), finding('dup of one')]), row('B', 'B1', [finding('one'), finding('noise')]), row('C', 'B1', []), row('D', 'B1', [finding('novel')])];
  const { blinded, key } = blind(results);
  assert.equal(blinded.length, 5);
  assert.ok(blinded.every((f) => !('arm' in f) && !JSON.stringify(f).match(/"arm"/)));
  const id = (arm, title) => Object.entries(key).find(([k, w]) => w.arm === arm && results.find((r) => r.arm === arm).structured.findings[w.index].title === title)[0];
  const adjudication = { findings: {
    [id('A', 'one')]: { label: 'TP-GT', gt: 'GT-01' }, [id('A', 'dup of one')]: { label: 'TP-GT', gt: 'GT-01' },
    [id('B', 'one')]: { label: 'TP-GT', gt: 'GT-01' }, [id('B', 'noise')]: { label: 'FP', root: 'noise' }, [id('D', 'novel')]: { label: 'TP-NOVEL', root: 'n1' },
  } };
  const groundTruth = { denominator: { primary_eligible: ['GT-01', 'GT-02'] }, defects: [{ id: 'GT-01', severity: 'P2' }, { id: 'GT-02', severity: 'P1' }] };
  const { summary, matrix } = score({ results, key, adjudication, groundTruth });
  assert.deepEqual(summary.A.recall, { matched: 1, denominator: 2, pct: 50 });
  assert.equal(summary.A.distinct_root_causes, 1);
  assert.equal(summary.B.precision.pct, 50);
  assert.equal(summary.C.recall.matched, 0);
  assert.equal(summary.D.novel_verified.length, 1);
  assert.equal(matrix['GT-02'].A.detected, false);
});
