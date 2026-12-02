import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ARMS, blindExport, classifyEvidence, composeArm, evidenceBlock, loadFrozen, loadGroundTruth, materializeEvidence, preflight, propositionBlock, propositionVerdicts, requirePrices, runDiagnosis, sha256, sliceText, stripIntervention,
} from '../benchmark/capability-decomposition/diagnose.mjs';

const frozen = loadFrozen();
const truth = loadGroundTruth();
const ANCHORED = 'header\nlots of production text\n\nCoverage report: put in coverage.reviewedPaths exactly the assigned files.\nfooter';

test('frozen plan: the order is exactly the full workload x arm set, bounded, with no retry or fallback', () => {
  const want = frozen.workloads.flatMap((w) => ARMS.map((a) => `${w.id}/${a}`)).sort();
  assert.deepEqual(frozen.order.map(([w, a]) => `${w}/${a}`).sort(), want);
  assert.equal(frozen.order.length, 15);
  assert.ok(frozen.order.length <= frozen.ceiling.executions);
  assert.ok(frozen.ceiling.executions * frozen.ceiling.per_execution_nominal_usd <= frozen.ceiling.max_nominal_cost_usd);
  assert.equal(frozen.model.fallback, false);
  assert.equal(frozen.model.retry, false);
  assert.match(frozen.approval.phrase, /^RUN-CAPABILITY-DIAGNOSIS-15-EXECUTIONS$/);
  // each workload sees every arm, and arm order is not the same for every workload (no systematic order effect)
  const orders = new Set(frozen.workloads.map((w) => frozen.order.filter(([id]) => id === w.id).map(([, a]) => a).join('')));
  assert.ok(orders.size >= 3);
  // the production baseline arm is not the first arm everywhere
  assert.ok(frozen.workloads.some((w) => frozen.order.find(([id]) => id === w.id)[1] !== 'A'));
});

test('frozen plan: every proposition has ground truth and decisive evidence; controls and targets are matched per workload', () => {
  const truthByProposition = new Map([...truth.targets, ...truth.controls].map((t) => [t.proposition, t]));
  const ids = frozen.workloads.flatMap((w) => w.propositions.map((p) => p.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...truthByProposition.keys()].sort(), [...ids].sort());
  for (const workload of frozen.workloads) {
    const sliceIds = new Set(workload.slices.map((s) => s.id));
    assert.equal(sliceIds.size, workload.slices.length);
    for (const proposition of workload.propositions) {
      const t = truthByProposition.get(proposition.id);
      assert.equal(t.workload, workload.id);
      assert.ok(t.decisive.length > 0);
      for (const d of t.decisive) {
        const slice = workload.slices.find((s) => s.id === d.slice);
        assert.ok(slice && slice.for.includes(proposition.id), `${proposition.id}: ${d.slice}`);
      }
    }
  }
  assert.equal(truth.targets.length, 4);
  assert.ok(truth.controls.length >= 4, 'at least one matched correct-behavior control per defect workload plus the clean workload');
  for (const w of frozen.workloads.filter((x) => x.id !== 'W5')) {
    const props = w.propositions.map((p) => truthByProposition.get(p.id).expected).sort();
    assert.deepEqual(props, ['HOLDS', 'VIOLATED'], `${w.id} pairs one target with one matched control`);
  }
});

test('model-visible frozen text carries no answer: propositions are neutral and slice labels are generic', () => {
  for (const w of frozen.workloads) {
    for (const p of w.propositions) {
      assert.ok(p.text.endsWith('?'), p.id);
      for (const term of truth.leak_terms) assert.ok(!p.text.toLowerCase().includes(term.toLowerCase()), `${p.id} leaks "${term}"`);
      for (const marker of ['GT-', 'UT-', 'P0', 'P1', 'P2']) assert.ok(!p.text.includes(marker), `${p.id} contains ${marker}`);
    }
    for (const s of w.slices) assert.ok(['changed-code', 'previous-code', 'caller', 'callee', 'previous-callee', 'test', 'module-exports'].includes(s.role), s.id);
  }
  const block = propositionBlock(frozen.workloads[0]);
  assert.match(block, /do not assert that any defect exists/);
  assert.match(block, /"holds" is as valid/);
});

test('arms differ from the production prompt by exactly one inserted block, and A is untouched', () => {
  const workload = frozen.workloads[0];
  const evidence = workload.slices.map((s) => ({ ...s, text: `${s.from}: code`, rev: s.rev }));
  const parts = { propositions: propositionBlock(workload), evidence: evidenceBlock(workload, evidence) };
  const a = composeArm('A', ANCHORED, parts);
  const b = composeArm('B', ANCHORED, parts);
  const c = composeArm('C', ANCHORED, parts);
  assert.equal(a, ANCHORED);
  assert.ok(b.includes('W1-P1') && !b.includes('Reference excerpts'));
  assert.ok(c.includes('W1-P1') && c.includes('Reference excerpts') && c.startsWith(b.slice(0, b.indexOf('Behavior verification'))));
  for (const [arm, prompt] of [['A', a], ['B', b], ['C', c]]) assert.equal(stripIntervention(prompt, arm, parts), ANCHORED);
  assert.ok(Buffer.byteLength(b) > Buffer.byteLength(a) && Buffer.byteLength(c) > Buffer.byteLength(b));
  assert.throws(() => composeArm('B', 'no anchor here', parts), /anchor/);
  assert.throws(() => composeArm('B', `${ANCHORED}${ANCHORED}`, parts), /anchor/);
});

test('production prompt still contains the unique coverage anchor (the experiment fails loudly if it changes)', async () => {
  const source = fs.readFileSync(new URL('../scripts/review.mjs', import.meta.url), 'utf8');
  assert.equal(source.split('Coverage report: put in coverage.reviewedPaths').length - 1, 1);
});

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capdecomp-'));
  const run = (...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  run('init', '-q');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.txt'), 'one\ntwo\nthree\nfour\n');
  run('add', '.');
  run('commit', '-q', '-m', 'base');
  const base = run('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'src/a.txt'), 'one\nTWO\nthree\nfour\n');
  run('commit', '-q', '-am', 'head');
  return { dir, base, head: run('rev-parse', 'HEAD') };
}

test('evidence slices are line-numbered, revision-pinned, hashed, and refuse out-of-range coordinates', () => {
  const { dir, base, head } = tempRepo();
  assert.equal(sliceText({ target: dir, rev: base, path: 'src/a.txt', from: 2, to: 3 }), '2: two\n3: three');
  assert.equal(sliceText({ target: dir, rev: head, path: 'src/a.txt', from: 2, to: 2 }), '2: TWO');
  assert.throws(() => sliceText({ target: dir, rev: head, path: 'src/a.txt', from: 3, to: 9 }), /outside/);
  assert.throws(() => sliceText({ target: dir, rev: head, path: 'src/a.txt', from: 0, to: 1 }), /outside/);
  const fake = { cases: { k: { base_sha: base, head_sha: head } } };
  const workload = { slices: [{ id: 'S1', case: 'k', rev: 'base', path: 'src/a.txt', from: 2, to: 2, role: 'previous-code', for: ['P'] }] };
  const [slice] = materializeEvidence(fake, workload, { k: dir });
  assert.equal(slice.sha256, sha256('2: two'));
});

const promptsFor = () => Object.fromEntries(frozen.workloads.map((w) => [w.id, Object.fromEntries(ARMS.map((a) => [a, `prompt ${w.id} ${a}`]))]));
const goodResult = { summary: 's', findings: [], prior_findings: [], coverage: { complete: true, reviewedPaths: [], unreviewedPaths: [], note: '' } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'capdecomp-out-'));

test('execution: one call per planned cell, in frozen order, no retry or fallback, and a stop on cost', async () => {
  const calls = [];
  const { rows, summary } = await runDiagnosis({
    frozen, prompts: promptsFor(), out: tmp(),
    runExecution: async ({ workload, arm, prompt }) => { calls.push(`${workload}/${arm}`); return { ok: true, structured: goodResult, meta: { cost_usd_nominal: 0.1 } }; },
  });
  assert.deepEqual(calls, frozen.order.map(([w, a]) => `${w}/${a}`));
  assert.equal(rows.length, 15);
  assert.equal(summary.stopped, null);
  const capped = await runDiagnosis({
    frozen, prompts: promptsFor(), out: tmp(),
    runExecution: async () => ({ ok: true, structured: goodResult, meta: { cost_usd_nominal: 1.5 } }),
  });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.summary.stopped, 'cumulative nominal cost');
});

test('execution: two consecutive infrastructure failures stop the run; an unknown cost is recorded as unknown, not zero', async () => {
  let n = 0;
  const failed = await runDiagnosis({
    frozen, prompts: promptsFor(), out: tmp(),
    runExecution: async () => { n += 1; return { ok: false, errorKind: 'unavailable', error: 'HTTP 503', meta: {} }; },
  });
  assert.equal(n, 2);
  assert.equal(failed.summary.stopped, 'consecutive infrastructure failures');
  let k = 0;
  const mixed = await runDiagnosis({
    frozen, prompts: promptsFor(), out: tmp(),
    runExecution: async () => { k += 1; return k === 1 ? { ok: false, errorKind: 'unavailable', meta: {} } : k === 2 ? { ok: true, structured: goodResult, meta: { cost_usd_nominal: 0.05 } } : { ok: false, errorKind: 'malformed', error: 'bad json', meta: {} }; },
  });
  assert.equal(mixed.rows.length, 3, 'a rejected request bills nothing and an unavailable result resets the streak, but a malformed result with no cost is unknown spend');
  assert.equal(mixed.rows[0].meta.cost_usd_nominal, undefined);
  assert.equal(mixed.summary.nominal_cost_usd_known, 0.05);
  assert.equal(mixed.rows[2].parse_ok, false);
  assert.match(mixed.summary.stopped, /^unknown cost after execution 3$/);
  const unknown = await runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => ({ ok: true, structured: goodResult, meta: {} }) });
  assert.equal(unknown.rows.length, 1, 'a successful execution of unknown cost stops the run');
  assert.match(unknown.summary.stopped, /unknown cost/);
  const thrown = await runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => { throw new Error('boom'); } });
  assert.equal(thrown.rows.length, 1, 'an exception leaves the spend unknown, so the run stops');
  assert.equal(thrown.rows[0].error_kind, 'exception');
});

test('execution: live mode refuses without BENCHMARK_LIVE and the exact approval phrase', async () => {
  await assert.rejects(runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => ({}), live: true, env: {} }), /refusing/);
  await assert.rejects(runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => ({}), live: true, env: { BENCHMARK_LIVE: '1', DIAGNOSIS_APPROVAL: 'yes' } }), /refusing/);
  const approved = { BENCHMARK_LIVE: '1', DIAGNOSIS_APPROVAL: frozen.approval.phrase };
  await assert.rejects(runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => { throw new Error('must not run'); }, live: true, env: approved }), /price configuration/);
  await assert.rejects(runDiagnosis({ frozen, prompts: promptsFor(), out: tmp(), runExecution: async () => ({}), live: true, env: { ...approved, DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.1', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.2' } }), /DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK/);
  assert.doesNotThrow(() => requirePrices({ DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.1', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.2', DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK: '0' }));
  await assert.rejects(runDiagnosis({ frozen, prompts: {}, out: tmp(), runExecution: async () => ({}) }), /no frozen prompt/);
});

test('blind export: findings only, random order per export, no arm or proposition id, key kept apart; verdicts scored separately', async () => {
  const withFinding = { ...goodResult, findings: [{ id: 'F1', severity: 'P1', title: 'W1-P1 violated', evidence: 'x' }] };
  const { rows } = await runDiagnosis({
    frozen, prompts: promptsFor(), out: tmp(),
    runExecution: async ({ arm }) => ({ ok: true, structured: { ...withFinding, summary: arm === 'A' ? 'plain' : 'W1-P1 VIOLATED - a.py:1\nW1-P2 HOLDS - b.py:2' }, meta: { cost_usd_nominal: 0.01 }, tool_events: [{ tool: 'Read', status: 'success', input: { file_path: 'x' } }] }),
  });
  const one = blindExport({ rows });
  assert.equal(one.blind.length, 15);
  for (const entry of one.blind) {
    assert.ok(!('arm' in entry) && !('summary' in entry) && !('tool_events' in entry) && !('prompt' in entry));
    assert.ok(!JSON.stringify(entry).includes('W1-P1'), 'proposition ids are redacted from findings');
  }
  assert.equal(new Set(one.key.map((k) => k.blind_id)).size, 15);
  assert.ok(one.key.every((k) => ARMS.includes(k.arm)));
  const reverse = blindExport({ rows, random: () => 0 });
  assert.notDeepEqual(reverse.key.map((k) => k.execution), one.key.map((k) => k.execution), 'the order is not a fixed function of the rows');
  const orders = new Set(Array.from({ length: 5 }, () => blindExport({ rows }).key.map((k) => k.execution).join()));
  assert.ok(orders.size > 1, 'repeated exports use fresh randomness');
  const verdicts = propositionVerdicts({ rows });
  assert.equal(verdicts.length, 10, 'B and C only');
  assert.deepEqual(verdicts[0].verdicts.map((v) => `${v.proposition} ${v.verdict}`), ['W1-P1 VIOLATED', 'W1-P2 HOLDS']);
});

test('evidence delivery separates pack, inline diff, Read, Grep and unknown; a missing Read is not "unseen"', () => {
  const slices = [
    { id: 'S-head', rev: 'head', path: 'src/a.py', from: 10, to: 12, text: '10: x = 1\n11: bad = f(y)\n12: z = 3' },
    { id: 'S-base', rev: 'base', path: 'src/a.py', from: 10, to: 11, text: '10: x = 1\n11: good = f(y)' },
  ];
  const head = [{ slice: 'S-head', contains: 'bad = f(y)' }];
  const base = [{ slice: 'S-base', contains: 'good = f(y)' }];
  const by = (arm, decisive, extra = {}) => classifyEvidence({ arm, decisive, slices, prompt: 'diff text\n', ...extra })[0].delivered_by;
  assert.deepEqual(by('A', head), ['unknown']);
  assert.deepEqual(by('A', head, { prompt: '+bad = f(y)\n' }), ['inline_diff']);
  assert.deepEqual(by('C', head, { prompt: 'diff\nReference excerpts ... bad = f(y)' }), ['inline_pack']);
  assert.deepEqual(by('A', head, { reads: [{ key: '/w/safe-target/src/a.py', spans: [[9, 12]] }] }), ['read_delivered']);
  assert.deepEqual(by('A', head, { reads: [{ key: '/w/safe-target/src/a.py', spans: [[1, 10]] }] }), ['unknown'], 'a span that stops short does not count');
  assert.deepEqual(by('A', base, { reads: [{ key: '/w/safe-target/src/a.py', spans: [[1, 99]] }] }), ['unknown'], 'a head Read does not deliver the base side');
  assert.deepEqual(by('A', base, { reads: [{ key: '/w/base-target/src/a.py', spans: [[11, 11]] }] }), ['read_delivered']);
  assert.deepEqual(by('A', head, { grepLog: [{ matches: [{ path: 'src/a.py', line: 11, text: 'bad = f(y)' }] }] }), ['grep_result']);
  assert.deepEqual(by('A', base, { grepLog: [{ matches: [{ path: 'src/a.py', line: 11, text: 'good = f(y)' }] }] }), ['unknown']);
});

test('production code and workflows are unchanged since the pinned baseline (the study adds no production change)', (t) => {
  const have = spawnSync('git', ['cat-file', '-e', `${frozen.production_baseline.commit}^{commit}`], { cwd: new URL('..', import.meta.url).pathname });
  if (have.status !== 0) return t.skip('baseline commit is not in this clone');
  const diff = spawnSync('git', ['diff', '--name-only', frozen.production_baseline.commit, 'HEAD', '--', ...frozen.production_baseline.unchanged_paths], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
  assert.equal(diff.stdout.trim(), '');
});

test('real frozen inputs: full offline preflight when pinned checkouts are supplied (CAPDECOMP_TRANSPORT[, CAPDECOMP_PRBOT])', (t) => {
  const transport = process.env.CAPDECOMP_TRANSPORT;
  if (!transport) return t.skip('set CAPDECOMP_TRANSPORT to a Jiaze-Li/Transport-all checkout to run the real preflight');
  const prbot = process.env.CAPDECOMP_PRBOT ?? path.resolve(new URL('..', import.meta.url).pathname);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capdecomp-work-'));
  const report = preflight({ targets: { transport_all: transport, pr_bot_119: prbot, pr_bot_137: prbot }, work });
  assert.deepEqual(report.problems, []);
  assert.equal(report.workloads.length, 5);
  for (const w of report.workloads) for (const arm of ARMS) assert.equal(w.arms[arm].coverage_source, 'inline_diff');
});
