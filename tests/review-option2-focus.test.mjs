import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPrompt } from '../scripts/review.mjs';
import { applyOption2Focus, buildVerificationQuestions } from '../benchmark/review-quality/option2-focus.mjs';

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
