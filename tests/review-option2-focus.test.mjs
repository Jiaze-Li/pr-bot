import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPrompt } from '../scripts/review.mjs';
import { applyOption2Focus, buildVerificationQuestions } from '../benchmark/review-quality/option2-focus.mjs';
import { buildPilotProviderEnv, exportBlindResults, preflightPilot, prepareCase, runPilot, scoreBlindResults, validateLivePricingConfig } from '../benchmark/review-quality/pilot-runner.mjs';
import { OPENCODE_GO_BASE_URL } from '../scripts/deepseek-provider.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function makePrompt(assigned, byPath, otherFiles = [], baseVersion = true) {
  const diffText = assigned.map((f) => byPath.get(f)?.text ?? '').join('\n');
  return buildPrompt({
    repo: 'owner/repo',
    prNumber: 99,
    head: 'abc1234',
    round: 1,
    pr: { title: 'Refactor and update providers', body: 'Preserve behavior and test coverage.' },
    assigned,
    diffText,
    needsRead: new Map(),
    otherFiles,
    deleted: [],
    pendingBlockers: [],
    knownFindings: [],
    batchNo: 1,
    maxTurns: 14,
    baseVersion,
  });
}

test('option2-focus extracts symbol-grounded questions using base-target/ for pre-existing files', () => {
  const byPath = new Map([
    ['transport/ppms/state.py', {
      text: [
        'diff --git a/transport/ppms/state.py b/transport/ppms/state.py',
        '@@ -70,3 +70,3 @@ def build_state():',
        '-safe_off_commands = ("SOUR:WAVE:ABOR", "CURR 0", "OUTP OFF")',
        '+safe_off_commands = ("SOUR:WAVE:ABOR", "OUTP OFF")',
      ].join('\n'),
    }],
    ['Other-files/test_ppms_run_save_zero.py', {
      text: [
        'diff --git a/Other-files/test_ppms_run_save_zero.py b/Other-files/test_ppms_run_save_zero.py',
        '@@ -40,2 +40,2 @@ def test_error_dialog():',
        '-    self.assertEqual(len(page.later), 1)',
        '+    self.assertGreaterEqual(len(page.later), 1)',
      ].join('\n'),
    }],
    ['scripts/deepseek-provider.mjs', {
      text: [
        'diff --git a/scripts/deepseek-provider.mjs b/scripts/deepseek-provider.mjs',
        '@@ -85,4 +85,4 @@ export async function runDeepSeek({',
        '-  const cost = estimateCostUsd({ usage, inputPrice, outputPrice });',
        '+  const cost = estimateCostUsd({ usage, inputPrice, outputPrice, thoughts: usage.thoughts_tokens });',
      ].join('\n'),
    }],
  ]);

  const questions = buildVerificationQuestions({
    assigned: [...byPath.keys()],
    byPath,
    otherFiles: ['tests/test_state.py'],
    baseVersion: true,
  });

  assert.ok(questions.length >= 3 && questions.length <= 6);
  assert.ok(questions.some((q) => q.includes('transport/ppms/state.py') && q.includes('build_state') && q.includes('base-target/transport/ppms/state.py')));
  assert.equal(questions.some((q) => q.includes('base-version/')), false, 'must use #142 base-target/, not base-version/');
  assert.ok(questions.some((q) => q.includes('Other-files/test_ppms_run_save_zero.py') && q.includes('test_error_dialog') && q.includes('assertGreaterEqual')));
  assert.ok(questions.some((q) => q.includes('scripts/deepseek-provider.mjs') && q.includes('runDeepSeek')));
});

test('option2-focus does not emit base-target/ comparison for newly added files', () => {
  const byPath = new Map([
    ['scripts/new-provider.mjs', {
      text: [
        'diff --git a/scripts/new-provider.mjs b/scripts/new-provider.mjs',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/scripts/new-provider.mjs',
        '@@ -0,0 +1,5 @@',
        '+export function estimateCostUsd({ usage }) {',
        '+  return usage.output_tokens + usage.thoughts_tokens;',
        '+}',
      ].join('\n'),
    }],
  ]);

  const questions = buildVerificationQuestions({
    assigned: ['scripts/new-provider.mjs'],
    byPath,
    baseVersion: true,
  });

  assert.ok(questions.length >= 1);
  assert.equal(questions.some((q) => q.includes('Behavior preservation') || q.includes('base-target/')), false);
  assert.ok(questions.some((q) => q.includes('estimateCostUsd')));
});

test('option2-focus scopes extraction to the assigned segment when segment is provided', () => {
  const fullChunk = {
    startLine: 100,
    text: [
      'diff --git a/ui/panel.py b/ui/panel.py',
      '@@ -10,2 +10,2 @@ def outside_segment_fn():',
      '-old_a = 1',
      '+new_a = 2',
      '@@ -500,2 +500,2 @@ def inside_segment_fn():',
      '-self.running = True',
      '+self.busy = False',
    ].join('\n'),
  };
  const byPath = new Map([['ui/panel.py', fullChunk]]);
  const questions = buildVerificationQuestions({
    assigned: ['ui/panel.py'],
    byPath,
    baseVersion: true,
    segment: { file: 'ui/panel.py', from: 104, to: 106, totalFrom: 100, totalTo: 106 },
  });

  assert.ok(questions.some((q) => q.includes('inside_segment_fn')));
  assert.equal(questions.some((q) => q.includes('outside_segment_fn')), false);
});

test('option2-focus emits no questions on pure documentation/no-signal diffs and caps at 6 questions', () => {
  const docsOnly = new Map([['README.md', { text: 'diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-old\n+new' }]]);
  assert.deepEqual(buildVerificationQuestions({ assigned: ['README.md'], byPath: docsOnly, baseVersion: false }), []);

  const prompt = makePrompt(['README.md'], docsOnly, [], false);
  assert.equal(applyOption2Focus(prompt, { assigned: ['README.md'], byPath: docsOnly, baseVersion: false }), prompt);
  assert.equal(prompt.includes('VERIFICATION FOCUS'), false, 'production buildPrompt must remain untouched');
});

test('applyOption2Focus injects before FILES ASSIGNED and throws if anchor is missing', () => {
  const byPath = new Map([
    ['scripts/a.mjs', { text: 'diff --git a/scripts/a.mjs b/scripts/a.mjs\n@@ -1,2 +1,2 @@ export function runA() {\n-  return 1;\n+  return 2;\n' }],
  ]);
  const basePrompt = makePrompt(['scripts/a.mjs'], byPath, [], true);
  const augmented = applyOption2Focus(basePrompt, { assigned: ['scripts/a.mjs'], byPath, baseVersion: true });
  const focusIdx = augmented.indexOf('VERIFICATION FOCUS');
  const filesIdx = augmented.indexOf('FILES ASSIGNED TO THIS BATCH');
  assert.ok(focusIdx > 0 && filesIdx > focusIdx);

  assert.throws(() => applyOption2Focus('prompt without anchor', { assigned: ['scripts/a.mjs'], byPath }), /unique FILES ASSIGNED anchor/);
});

test('pilot-manifest.json and pilot-ground-truth.json are consistent and free of answer-key leaks', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark/review-quality/pilot-manifest.json'), 'utf8'));
  const gt = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark/review-quality/pilot-ground-truth.json'), 'utf8'));

  assert.equal(manifest.frozen_before_runs, true);
  assert.equal(gt.frozen_before_runs, true);
  assert.equal(manifest.model.provider, 'deepseek');
  assert.equal(manifest.model.effort, 'high');
  assert.deepEqual(Object.keys(manifest.arms), ['A', 'B']);
  assert.equal(manifest.workloads.length, 7);
  assert.equal(manifest.ceiling.executions, 14);
  assert.equal(manifest.workloads.length * Object.keys(manifest.arms).length, manifest.ceiling.executions);

  const workloadIds = new Set(manifest.workloads.map((w) => w.id));
  for (const d of gt.defects) assert.ok(workloadIds.has(d.workload), `missing workload ${d.workload}`);
  for (const c of gt.clean_controls) assert.ok(workloadIds.has(c.workload), `missing clean control ${c.workload}`);

  const sampleDiff = new Map([
    ['scripts/deepseek-provider.mjs', { text: 'diff --git a/scripts/deepseek-provider.mjs b/scripts/deepseek-provider.mjs\n@@ -85,2 +85,2 @@ export async function runDeepSeek() {\n-  const x = 1;\n+  const x = 2;' }],
  ]);
  const armBPrompt = applyOption2Focus(makePrompt(['scripts/deepseek-provider.mjs'], sampleDiff, [], true), {
    assigned: ['scripts/deepseek-provider.mjs'],
    byPath: sampleDiff,
    baseVersion: true,
  });
  for (const term of gt.leak_terms) {
    assert.equal(armBPrompt.includes(term), false, `prompt leaked evaluator term: ${term}`);
  }
});

test('option2-focus detects cross-file migration via shared non-trivial symbols and ignores generic/new-feature files', () => {
  const byPath = new Map([
    ['transport/ppms/state.py', {
      text: [
        'diff --git a/transport/ppms/state.py b/transport/ppms/state.py',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/transport/ppms/state.py',
        '@@ -0,0 +1,6 @@',
        '+PPMS_DEFAULT_RESOURCES = {"6221": "GPIB0::30::INSTR"}',
        '+def emergency_outputs_off():',
        '+    if hasattr(self, "dev"):',
        '+        return ("SOUR:WAVE:ABOR", "OUTP OFF")',
      ].join('\n'),
    }],
    ['transport/ppms/app.py', {
      text: [
        'diff --git a/transport/ppms/app.py b/transport/ppms/app.py',
        '@@ -10,4 +10,1 @@',
        '-PPMS_DEFAULT_RESOURCES = {"6221": "GPIB0::30::INSTR"}',
        '-def cleanup():',
        '-    pass',
      ].join('\n'),
    }],
    ['scripts/brand_new_feature.py', {
      text: [
        'diff --git a/scripts/brand_new_feature.py b/scripts/brand_new_feature.py',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/scripts/brand_new_feature.py',
        '@@ -0,0 +1,4 @@',
        '+def cleanup():',
        '+    return 1',
        '+def compute_brand_new_metric():',
        '+    return 42',
      ].join('\n'),
    }],
  ]);

  const stateQuestions = buildVerificationQuestions({ assigned: ['transport/ppms/state.py'], byPath, baseVersion: true });
  assert.ok(stateQuestions.some((q) => q.includes('Cross-file migration') && q.includes('base-target/transport/ppms/app.py') && q.includes('PPMS_DEFAULT_RESOURCES')));
  assert.equal(stateQuestions.some((q) => q.includes('Test integrity')), false, 'hasattr in production code must not emit Test integrity');

  const newFeatureQuestions = buildVerificationQuestions({ assigned: ['scripts/brand_new_feature.py'], byPath, baseVersion: true });
  assert.equal(newFeatureQuestions.some((q) => q.includes('Cross-file migration')), false, 'generic cleanup() must not trigger migration hint');
});

function createSyntheticRepo(tmpRoot) {
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args) => {
    const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  runGit(['init']);
  runGit(['config', 'user.email', 'test@example.com']);
  runGit(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'old_mod.py'), 'DEFAULT_TIMEOUT = 10\ndef compute_val(x):\n    return x + 1\n');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'base']);
  const baseSha = runGit(['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(repoDir, 'old_mod.py'), 'def placeholder():\n    return 0\n');
  fs.writeFileSync(path.join(repoDir, 'new_mod.py'), 'DEFAULT_TIMEOUT = 20\ndef compute_val(x):\n    return x + 2\n');
  fs.writeFileSync(path.join(repoDir, 'clean_mod.py'), 'def unrelated_fn():\n    return True\n');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'head']);
  const headSha = runGit(['rev-parse', 'HEAD']);
  return { repoDir, baseSha, headSha };
}

test('pilot-runner enforces live approval gate, stop rules, blind export, and offline preflight', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-bot-pilot-'));
  try {
    const { repoDir, baseSha, headSha } = createSyntheticRepo(tmpRoot);
    const workDir = path.join(tmpRoot, 'work');
    const outDir = path.join(tmpRoot, 'out');
    const manifest = {
      benchmark: 'synthetic-pilot-test',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'high' },
      limits: { maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 480000 },
      arms: {
        A: { label: 'baseline_142', prompt: 'production', baseVersion: true },
        B: { label: 'option2_focus', prompt: 'option2', baseVersion: true },
      },
      cases: {
        synth: { repo: 'owner/synth', base_sha: baseSha, head_sha: headSha, merge_base_sha: baseSha },
      },
      workloads: [
        { id: 'W1', case: 'synth', kind: 'historical_defect', files: ['new_mod.py'] },
        { id: 'W2', case: 'synth', kind: 'clean_control', files: ['clean_mod.py'] },
      ],
      ceiling: { executions: 4, max_nominal_cost_usd: 2.0 },
      stop: { consecutive_infrastructure_failures: 2, arm_nominal_cost_usd: 3.0 },
      approval: { phrase: 'TEST-APPROVAL-PHRASE' },
    };
    const gt = {
      defects: [{ id: 'D-1', workload: 'W1', severity: 'P2', path: 'new_mod.py' }],
      clean_controls: [{ workload: 'W2', expected_p0_p2_defects: 0 }],
      leak_terms: ['SECRET_ANSWER_LEAK'],
    };

    prepareCase({ caseId: 'synth', caseSpec: manifest.cases.synth, targetRepoDir: repoDir, workDir, prMeta: { number: 1, title: 'Migrate', body: 'Preserve behavior' } });
    const preflight = preflightPilot({ manifest, groundTruth: gt, workDir, outDir });
    assert.equal(preflight.planned_executions, 4);
    assert.equal(preflight.workloads.every((w) => w.only_option2_differs), true);
    assert.ok(fs.existsSync(path.join(outDir, 'prompt-diff-W1.txt')));

    // Live gate refuses without BENCHMARK_LIVE=1 and exact approval phrase, and refuses without pricing config.
    await assert.rejects(() => runPilot({ manifest, groundTruth: gt, workDir, outDir, env: {} }), /refusing live execution/);
    assert.throws(() => validateLivePricingConfig({}), /DEEPSEEK_INPUT_PRICE_PER_MTOK/);
    await assert.rejects(() => runPilot({
      manifest, groundTruth: gt, workDir, outDir,
      env: { BENCHMARK_LIVE: '1', BENCHMARK_APPROVAL: 'TEST-APPROVAL-PHRASE' },
    }), /DEEPSEEK_INPUT_PRICE_PER_MTOK/);

    // Provider env locks OpenCode Go, DeepSeek model, and High effort regardless of caller env overrides.
    const lockedEnv = buildPilotProviderEnv({
      manifest,
      item: { caseDir: path.join(workDir, 'synth') },
      env: {
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
        DEEPSEEK_MODEL: 'wrong-model',
        DEEPSEEK_REASONING_EFFORT: 'low',
        REVIEW_FALLBACK_PROVIDER: 'gemini',
        OPENCODE_GO_API_KEY: 'test-key',
        DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.1',
        DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.2',
      },
    });
    assert.equal(lockedEnv.DEEPSEEK_BASE_URL, OPENCODE_GO_BASE_URL);
    assert.equal(lockedEnv.DEEPSEEK_MODEL, 'deepseek-v4.1-flash');
    assert.equal(lockedEnv.DEEPSEEK_REASONING_EFFORT, 'high');
    assert.equal(lockedEnv.REVIEW_FALLBACK_PROVIDER, '');

    // Fake runner: Arm A succeeds on W1 and triggers arm_nominal_cost_threshold -> W2 skipped;
    // Arm B FAILS on W1 with UNKNOWN nominal cost (null) -> W2 skipped due to unknown_nominal_cost.
    let callIdx = 0;
    const fakeRunModel = async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          ok: true,
          structured: {
            summary: 'ok',
            findings: [{ severity: 'P2', title: 'Changed timeout', path: 'new_mod.py', failure_path: 'DEFAULT_TIMEOUT' }],
            prior_findings: [],
            coverage: { complete: true, reviewedPaths: ['new_mod.py'], unreviewedPaths: [], note: 'done' },
          },
          meta: {
            num_turns: 2,
            input_tokens: 100,
            cache_read_input_tokens: 50,
            output_tokens: 20,
            thoughts_tokens: 15,
            cost_usd_nominal: 3.1, // Exceeds arm_nominal_cost_usd=3.0 on W1 -> W2 skipped for Arm A
            timing: { api_ms: 500, tool_ms: 10, turns: [{ turn: 1, total_ms: 200 }, { turn: 2, total_ms: 300, thoughts_tokens: 15 }] },
          },
        };
      }
      return {
        ok: false,
        errorKind: 'timeout',
        error: 'simulated 504 after partial usage',
        meta: { num_turns: 1, cost_usd_nominal: null },
      };
    };

    const res = await runPilot({ manifest, groundTruth: gt, workDir, outDir, runModel: fakeRunModel });
    assert.equal(res.records.length, 4);
    assert.equal(res.records[0].status, 'completed');
    assert.equal(res.records[0].model_config.endpoint, OPENCODE_GO_BASE_URL);
    assert.equal(res.records[0].model_config.model, 'deepseek-v4.1-flash');
    assert.equal(res.records[0].model_config.effort, 'high');
    assert.equal(res.records[0].last_turn_reasoning_tokens, 15);
    assert.equal(res.records[0].parallel_utilization, 'NOT MEASURED');
    assert.equal(res.records[1].status, 'skipped');
    assert.equal(res.records[1].reason, 'arm_nominal_cost_threshold');
    assert.equal(res.records[2].status, 'technical_failure');
    assert.equal(res.records[2].cost_usd_nominal, null);
    assert.equal(res.records[2].arm_nominal_cost_so_far, null);
    assert.equal(res.records[3].status, 'skipped');
    assert.equal(res.records[3].reason, 'unknown_nominal_cost');

    // Blind export shuffles order (test with deterministic reverse RNG) and strips arm fields.
    const { blind, key } = exportBlindResults(res.records, { randInt: () => 0 });
    assert.equal(blind.some((b) => 'arm' in b || 'arm_nominal_cost_so_far' in b), false);
    assert.equal(key.length, 4);
    assert.notEqual(key[0].original_index, 0);

    // Without independent root-cause judgements, path matches are auxiliary only (never a detection verdict).
    const unjudged = scoreBlindResults(blind, gt);
    const armAW1Blind = key.find((k) => k.original_index === 0).blind_id;
    const armAW1Score = unjudged.find((s) => s.blind_id === armAW1Blind);
    assert.equal(armAW1Score.outcome, 'pending_independent_review');
    assert.deepEqual(armAW1Score.auxiliary_path_hits, ['D-1']);
    assert.equal(armAW1Score.detected_targets, null);

    // Incomplete coverage (not_covered) preserves reported findings for independent adjudication.
    const notCoveredSample = [{
      blind_id: 'BLIND-NC',
      workload: 'W1',
      status: 'completed',
      coverage_complete: false,
      findings: [{ severity: 'P2', title: 'Changed timeout', path: 'new_mod.py', failure_path: 'DEFAULT_TIMEOUT' }],
    }];
    const ncPending = scoreBlindResults(notCoveredSample, gt);
    assert.equal(ncPending[0].outcome, 'not_covered_pending_review');
    assert.equal(ncPending[0].coverage_complete, false);
    assert.equal(ncPending[0].p0_p2_reported, 1);

    const ncJudged = scoreBlindResults(notCoveredSample, gt, {
      judgements: { 'BLIND-NC': { matched_target_ids: ['D-1'], novel_verified_count: 1, false_positive_count: 0 } },
    });
    assert.equal(ncJudged[0].outcome, 'adjudicated');
    assert.equal(ncJudged[0].coverage_complete, false);
    assert.deepEqual(ncJudged[0].detected_targets, ['D-1']);
    assert.equal(ncJudged[0].novel_verified_count, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
