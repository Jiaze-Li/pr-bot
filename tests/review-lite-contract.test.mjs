import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  BOT_LOGIN, MARKER, extractRequirementsAndEvidence, validateV3State,
  renderV3Comment, evaluateV3Comment, commitStatusForV3,
} from '../scripts/review-lite-contract.mjs';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const S3 = '3'.repeat(64);
const S4 = '4'.repeat(64);
const S5 = '5'.repeat(64);

const makeValidState = (overrides = {}) => ({
  schema_version: 3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
  status: 'READY', reason: 'review concluded',
  scope: { merge_base_sha: H2, requirements_sha256: S3, requirements_truncated: false, files_sha256: S4, total_files: 4, skipped_files: 0 },
  review: { kind: 'full' },
  batches: { total: 1, usable: 1, partial: 0, failed: 0 },
  coverage: { kind: 'full', files_total: 4, files_assigned: 4, files_unassigned: 0, files_failed: 0, bytes_total: 4000, bytes_unassigned: 0, unassigned_paths: [], failed_paths: [], not_examined_paths: [] },
  execution: { elapsed_seconds: 30, warnings: [] },
  evidence: { status: 'absent' },
  findings: [], run_id: '101', updated_at: '2026-12-06T00:00:00Z',
  ...overrides,
});

const wrapComment = (state) => `${MARKER}\n\`\`\`json\n${JSON.stringify(state)}\n\`\`\`\n`;

test('pinned v3 contract fixtures match expected consumer decisions', () => {
  const fixture = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/review-contract.json'), 'utf8'));
  for (const c of fixture.cases) {
    const res = evaluateV3Comment({
      ...c.input,
      authorLogin: c.input.authorLogin ?? BOT_LOGIN,
      authorType: c.input.authorType ?? 'Bot',
      body: c.input.body ?? wrapComment(c.input.state),
    });
    assert.equal(res.decision, c.expected.decision, c.name);
    assert.equal(res.fatal, c.expected.fatal, c.name);
    if (c.expected.stop_code) assert.equal(res.stop_code, c.expected.stop_code, c.name);
  }
});

test('consumer table: stale, untrusted, and fatal v3 cases', () => {
  const baseArgs = {
    repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1,
    currentMergeBase: H2, currentRequirementsSha256: S3,
    authorLogin: BOT_LOGIN, authorType: 'Bot',
  };
  const evalState = (st, extra = {}) => evaluateV3Comment({ ...baseArgs, ...extra, body: wrapComment(st) });

  // Non-fatal WAIT
  assert.deepEqual(evalState(makeValidState(), { authorType: 'User', authorLogin: 'attacker' }).fatal, false);
  assert.equal(evalState(makeValidState(), { currentHead: H2 }).decision, 'WAIT');
  assert.equal(evalState(makeValidState(), { currentMergeBase: H1 }).decision, 'WAIT');
  assert.equal(evalState(makeValidState(), { currentRequirementsSha256: S4 }).decision, 'WAIT');
  assert.equal(evalState(makeValidState({ status: 'IN_PROGRESS' })).decision, 'WAIT');

  // Same-HEAD STOPPED with stale scope is still reported
  const stoppedStale = evalState(makeValidState({ status: 'STOPPED', stop_code: 'execution_failed', batches: { total: 1, usable: 0, partial: 0, failed: 1 }, coverage: undefined }), { currentMergeBase: H1 });
  assert.equal(stoppedStale.decision, 'STOPPED');

  // Fatal cases
  const fatalCases = [
    makeValidState({ batches: { total: 2, usable: 1, partial: 0, failed: 0 } }),
    makeValidState({ batches: { total: 1, usable: 0, partial: 0, failed: 1 }, coverage: { kind: 'partial', files_total: 4, files_assigned: 0, files_unassigned: 0, files_failed: 4, bytes_total: 4000, bytes_unassigned: 0, unassigned_paths: [], failed_paths: [], not_examined_paths: [] } }),
    makeValidState({ batches: { total: 9, usable: 9, partial: 0, failed: 0 } }),
    makeValidState({ coverage: { kind: 'full', files_total: 4, files_assigned: 3, files_unassigned: 0, files_failed: 0, bytes_total: 4000, bytes_unassigned: 0, unassigned_paths: [], failed_paths: [], not_examined_paths: [] } }),
    makeValidState({ review: { kind: 'incremental' } }),
    makeValidState({ review: { kind: 'full', from_sha: H2 } }),
    makeValidState({ review: { kind: 'incremental', from_sha: H2 }, batches: { total: 2, usable: 2, partial: 0, failed: 0 } }),
    makeValidState({ status: 'READY', findings: [{ id: 'F001', severity: 'P1', title: 't', path: 'a.js', failure_path: 'fp', verification: 'OPEN', checked_head_sha: H1 }] }),
    makeValidState({ status: 'CHANGES_REQUESTED', findings: [] }),
    makeValidState({ findings: [{ id: 'F001', severity: 'P1', title: 't', path: 'a.js', failure_path: 'fp', verification: 'FIXED', checked_head_sha: H1, note: '   ' }] }),
    makeValidState({ status: 'STOPPED', stop_code: 'capacity', coverage: undefined }),
    makeValidState({ status: 'STOPPED', stop_code: 'findings_overflow', coverage: undefined }),
    makeValidState({ omitted_blockers: 1 }),
  ];
  for (const st of fatalCases) {
    const r = evalState(st);
    assert.equal(r.decision, 'WAIT');
    assert.equal(r.fatal, true, `expected fatal for ${JSON.stringify(st)}`);
  }

  // Seen blocker missing -> fatal unless resetObservation
  assert.equal(evalState(makeValidState(), { seenBlockerIds: ['F001'] }).fatal, true);
  assert.equal(evalState(makeValidState(), { seenBlockerIds: ['F001'], resetObservation: true }).decision, 'READY');
});

test('evidence parsing: all 5 statuses and report-only digest stability', () => {
  const baseBody = 'Goal: fix bug';
  const r0 = extractRequirementsAndEvidence({ title: 'PR', body: baseBody }, H1);
  assert.equal(r0.evidence.status, 'absent');

  const withReport = `${baseBody}\n<!-- pr-bot:report:begin -->\nstatus\n<!-- pr-bot:report:end -->\n`;
  const r1 = extractRequirementsAndEvidence({ title: 'PR', body: withReport }, H1);
  assert.equal(r0.requirements_sha256, r1.requirements_sha256);

  const onlyReport = '<!-- pr-bot:report:begin -->\nhello\n<!-- pr-bot:report:end -->';
  const rOnly = extractRequirementsAndEvidence({ title: 'PR', body: onlyReport }, H1);
  assert.equal(rOnly.contract, '');

  const used = `<!-- pr-bot:report:begin -->\n<!-- pr-bot:verification:begin head=${H1} -->\nVerified: npm test\n<!-- pr-bot:verification:end -->\n<!-- pr-bot:report:end -->`;
  assert.equal(extractRequirementsAndEvidence({ title: 'PR', body: used }, H1).evidence.status, 'used');
  assert.equal(extractRequirementsAndEvidence({ title: 'PR', body: used }, H2).evidence.status, 'stale');

  const oversized = `<!-- pr-bot:report:begin -->\n<!-- pr-bot:verification:begin head=${H1} -->\n${'x'.repeat(4001)}\n<!-- pr-bot:verification:end -->\n<!-- pr-bot:report:end -->`;
  assert.equal(extractRequirementsAndEvidence({ title: 'PR', body: oversized }, H1).evidence.status, 'oversized');

  const outside = `<!-- pr-bot:verification:begin head=${H1} -->\nVerified\n<!-- pr-bot:verification:end -->`;
  assert.equal(extractRequirementsAndEvidence({ title: 'PR', body: outside }, H1).evidence.status, 'invalid');
});

test('40 maximal P0-P2 entries + largest envelope + JSON escaping fit in 60,000 chars', () => {
  const findings = Array.from({ length: 40 }, (_, i) => ({
    id: `F${String(i + 1).padStart(3, '0')}`,
    severity: 'P1',
    title: `title "quote" \\ ${'t'.repeat(180)}`.slice(0, 200),
    path: `${'a/'.repeat(128)}f.js`.slice(0, 260),
    failure_path: `step "1" \\ ${'x'.repeat(280)}`.slice(0, 300),
    verification: 'STILL_OPEN',
    checked_head_sha: H1,
    note: `note "ok" \\ ${'n'.repeat(180)}`.slice(0, 200),
  }));
  const p3 = Array.from({ length: 20 }, (_, i) => ({
    id: `F${String(41 + i).padStart(3, '0')}`, severity: 'P3', title: 'minor', path: 'a.js', failure_path: 'fp', verification: 'OPEN', checked_head_sha: H1,
  }));
  const st = makeValidState({
    status: 'CHANGES_REQUESTED',
    reason: 'r'.repeat(500),
    batches: { total: 8, usable: 7, partial: 1, failed: 1 },
    coverage: {
      kind: 'partial', files_total: 200, files_assigned: 100, files_unassigned: 90, files_failed: 10, bytes_total: 900000, bytes_unassigned: 500000,
      unassigned_paths: Array.from({ length: 15 }, (_, i) => `u${i}/${'x'.repeat(95)}`.slice(0, 100)),
      failed_paths: Array.from({ length: 10 }, (_, i) => `f${i}/${'y'.repeat(95)}`.slice(0, 100)),
      not_examined_paths: Array.from({ length: 10 }, (_, i) => `n${i}/${'z'.repeat(95)}`.slice(0, 100)),
    },
    execution: { elapsed_seconds: 700, warnings: [{ code: 'slow_run', count: 1, detail: 'w'.repeat(120) }, { code: 'fallback_used', count: 1, detail: 'Gemini' }] },
    evidence: { status: 'used', sha256: S5 },
    findings: [...findings, ...p3],
  });
  assert.equal(validateV3State(st), null);
  const rendered = renderV3Comment(st);
  assert.ok(rendered.length <= 60000, `rendered length ${rendered.length} exceeded 60000`);
  const parsed = JSON.parse(rendered.match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.equal(parsed.findings.filter((f) => f.severity !== 'P3').length, 40);
  assert.equal(commitStatusForV3(makeValidState({ batches: { total: 2, usable: 1, partial: 0, failed: 1 }, coverage: { kind: 'partial', files_total: 10, files_assigned: 5, files_unassigned: 0, files_failed: 5, bytes_total: 1000, bytes_unassigned: 0, unassigned_paths: [], failed_paths: ['a.js'], not_examined_paths: [] } })).state, 'success');
});

test('Lite entry point imports none of legacy orchestration modules', () => {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import './scripts/review-lite.mjs';
    import './scripts/model-provider.mjs';
    console.log('ok');
  `], { encoding: 'utf8' });
  assert.equal(out.trim(), 'ok');
  const forbidden = ['scripts/review.mjs', 'scripts/review-engine.mjs', 'scripts/review-contract.mjs', 'scripts/review-planning.mjs', 'scripts/read-visibility.mjs', 'scripts/migrate-v1.mjs'];
  const src = ['scripts/review-lite.mjs', 'scripts/review-lite-contract.mjs', 'scripts/review-lite-plan.mjs', 'scripts/review-lite-output.mjs']
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  for (const mod of forbidden) {
    assert.ok(!src.includes(path.basename(mod)), `Lite must not import ${mod}`);
  }
});
