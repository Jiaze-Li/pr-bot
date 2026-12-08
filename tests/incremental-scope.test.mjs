import test from 'node:test';
import assert from 'node:assert/strict';
import { selectIncrementalScope } from '../scripts/review-lite-plan.mjs';
import { computeAssignmentRef } from '../scripts/review-lite-output.mjs';
import { runLiteReview, planLiteReview } from '../scripts/review-lite.mjs';
import { MARKER, extractRequirementsAndEvidence, evaluateV3Comment, renderV3Comment, fullScopeCountError } from '../scripts/review-lite-contract.mjs';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const BASE = '3'.repeat(40);
const REQ = 'a'.repeat(64);
const BOT = 'jiaze-claude-review-bot[bot]';

const makeDiff = (f, lines) => `diff --git a/${f} b/${f}\nindex 1111111..2222222 100644\n--- a/${f}\n+++ b/${f}\n@@ -1,2 +1,2 @@\n${lines.join('\n')}\n`;
const chunk = (f, lines = ['+1']) => { const text = makeDiff(f, lines); return { path: f, text, bytes: Buffer.byteLength(text), status: 'modified' }; };
const files65 = Array.from({ length: 65 }, (_, i) => `src/f${i}.js`);
const fullChunks = files65.map((f) => chunk(f));
const fullDiffPaths = new Set(files65);
const prior = (over = {}) => ({ schema_version: 3, status: 'READY', head_sha: H1, scope: { merge_base_sha: BASE, requirements_sha256: REQ, requirements_truncated: false }, coverage: { kind: 'full' }, ...over });
const select = (over = {}) => selectIncrementalScope({
  priorState: prior(), mergeBaseSha: BASE, requirementsSha256: REQ, requirementsTruncated: false, isAncestor: true,
  deltaChunks: files65.slice(0, 5).map((f) => chunk(f, ['+2'])), fullDiffPaths, fullChunks, blockerPaths: new Set(), ...over,
});

test('65-file PR: 5-file follow-up fix is incremental, and every fallback branch reports an exact reason', () => {
  const ok = select();
  assert.equal(ok.kind, 'incremental');
  assert.match(ok.reason, /^eligible: 5 delta file\(s\), 0 outstanding-blocker/);
  assert.equal(ok.chunks.length, 5);

  const cases = [
    [{ priorState: null }, 'no prior v3 conclusion'],
    [{ priorState: prior({ status: 'IN_PROGRESS' }) }, 'prior state not concluded'],
    [{ priorState: prior({ coverage: { kind: 'partial' } }) }, 'prior coverage was partial'],
    [{ priorState: prior({ review: { kind: 'full' }, scope: { ...prior().scope, total_files: 65, skipped_files: 0 }, coverage: { kind: 'full', files_total: 60 } }) }, 'prior full baseline file count inconsistent'],
    [{ priorState: prior({ review: { kind: 'full' }, scope: { ...prior().scope, total_files: 65, skipped_files: 5 }, coverage: { kind: 'full', files_total: 65 } }) }, 'prior full baseline file count inconsistent'],
    [{ mergeBaseSha: '4'.repeat(40) }, 'merge base changed'],
    [{ requirementsSha256: 'b'.repeat(64) }, 'requirements changed or truncated'],
    [{ requirementsTruncated: true }, 'requirements changed or truncated'],
    [{ isAncestor: false }, 'prior HEAD is not an ancestor'],
    [{ isAncestor: false, ancestryUnavailable: true }, 'ancestry check unavailable'],
    [{ deltaChunks: [] }, 'delta unavailable or empty'],
    [{ deltaError: true }, 'delta unavailable or empty'],
    [{ deltaChunks: [{ ...chunk(files65[0]), status: 'renamed' }] }, 'delta includes renamed or non-PR-diff changes'],
    [{ deltaChunks: [chunk('not/in/pr.js')] }, 'delta includes renamed or non-PR-diff changes'],
    [{ deltaChunks: [{ ...chunk('test/new.test.js'), status: 'added' }] }, 'delta includes renamed or non-PR-diff changes'],
  ];
  for (const [over, reason] of cases) {
    const r = select(over);
    assert.equal(r.kind, 'full', reason);
    assert.equal(r.reason, reason);
  }
  const big = chunk(files65[0], Array.from({ length: 1200 }, (_, i) => `+const l${i} = "${'x'.repeat(80)}";`));
  const oversized = select({ deltaChunks: [big] });
  assert.equal(oversized.kind, 'full');
  assert.equal(oversized.reason, 'delta exceeds one ordinary batch');
});

test('a follow-up that adds or deletes PR files stays incremental', () => {
  const paths = new Set([...files65, 'test/new.test.js']);
  const r = select({
    fullDiffPaths: paths,
    deltaChunks: [chunk(files65[0], ['+2']), { ...chunk('test/new.test.js'), status: 'added' }, { ...chunk(files65[1]), status: 'deleted' }],
  });
  assert.equal(r.kind, 'incremental');
  assert.match(r.reason, /^eligible: 3 delta file\(s\)/);
  assert.deepEqual(r.packed.batches[0].paths.sort(), [files65[0], files65[1], 'test/new.test.js'].sort());
});

test('outstanding blockers outside the delta join the single batch; overflow or missing path falls back to full', () => {
  const r = select({ blockerPaths: new Set([files65[40], files65[2]]) });
  assert.equal(r.kind, 'incremental');
  assert.match(r.reason, /5 delta file\(s\), 1 outstanding-blocker file\(s\) outside delta/);
  assert.deepEqual(r.packed.batches[0].paths.sort(), [...files65.slice(0, 5), files65[40]].sort());

  const bigFull = [...fullChunks, chunk('src/huge.js', Array.from({ length: 1200 }, (_, i) => `+const l${i} = "${'x'.repeat(80)}";`))];
  const over = select({ fullChunks: bigFull, fullDiffPaths: new Set([...files65, 'src/huge.js']), blockerPaths: new Set(['src/huge.js']) });
  assert.equal(over.kind, 'full');
  assert.equal(over.reason, 'delta plus outstanding blocker files exceed one ordinary batch');

  const gone = select({ blockerPaths: new Set(['src/removed.js']) });
  assert.equal(gone.kind, 'full');
  assert.equal(gone.reason, 'outstanding blocker path not in reviewable PR diff');
});

test('consistent full baseline (with skipped files) and incremental baselines stay eligible', () => {
  const okFull = prior({ review: { kind: 'full' }, scope: { ...prior().scope, total_files: 65, skipped_files: 5 }, coverage: { kind: 'full', files_total: 60 } });
  assert.equal(select({ priorState: okFull }).kind, 'incremental');
  const incBase = prior({ review: { kind: 'incremental', from_sha: H1 }, scope: { ...prior().scope, total_files: 65, skipped_files: 0 }, coverage: { kind: 'full', files_total: 5 } });
  assert.equal(select({ priorState: incBase }).kind, 'incremental');
});

test('requirements digest: report-only edits are stable, real requirement edits change it', () => {
  const body = 'Goal: fix bug\nAcceptance: tests pass';
  const base = extractRequirementsAndEvidence({ title: 'T', body }, H1).requirements_sha256;
  const withReport = `${body}\n<!-- pr-bot:report:begin -->\nnotes v2\n<!-- pr-bot:report:end -->\n`;
  assert.equal(extractRequirementsAndEvidence({ title: 'T', body: withReport }, H1).requirements_sha256, base);
  assert.notEqual(extractRequirementsAndEvidence({ title: 'T', body: `${body}\nAcceptance: also lint` }, H1).requirements_sha256, base);
  assert.notEqual(extractRequirementsAndEvidence({ title: 'Other', body }, H1).requirements_sha256, base);
});

const priorState = (findings, extra = {}) => ({
  schema_version: 3, repo: 'owner/repo', pr_number: 123, head_sha: H1, status: findings.length ? 'CHANGES_REQUESTED' : 'READY', reason: 'r',
  scope: { merge_base_sha: BASE, requirements_sha256: null, requirements_truncated: false, files_sha256: '4'.repeat(64), total_files: 3, skipped_files: 0 },
  review: { kind: 'full' }, batches: { total: 1, usable: 1, partial: 0, failed: 0 },
  coverage: { kind: 'full', files_total: 3, files_assigned: 3, files_unassigned: 0, files_failed: 0, bytes_total: 300, bytes_unassigned: 0, unassigned_paths: [], failed_paths: [], not_examined_paths: [] },
  execution: { elapsed_seconds: 1, warnings: [] }, evidence: { status: 'absent' }, findings, run_id: '1', updated_at: '2026-12-06T00:00:00Z', ...extra,
});

const harness = ({ findings, delta, ancestry = 'ahead', priorOver = {} }) => {
  const pr = { state: 'open', draft: false, head_sha: H2, base_sha: BASE, title: 'T', body: 'B' };
  const { requirements_sha256 } = extractRequirementsAndEvidence(pr, H2);
  const st = priorState(findings, priorOver);
  st.scope.requirements_sha256 = requirements_sha256;
  let comments = [{ id: '1', type: 'Bot', login: BOT, body: `${MARKER}\n\`\`\`json\n${JSON.stringify(st)}\n\`\`\`\n` }];
  const gh = {
    getPr: async () => pr, getMergeBase: async () => BASE, readRecords: async () => comments,
    createComment: async (b) => { comments.push({ id: '9', type: 'Bot', login: BOT, body: b }); return '9'; },
    patchComment: async (id, b) => { comments = comments.map((c) => (String(c.id) === String(id) ? { ...c, body: b } : c)); },
    postStatus: async () => {},
    getRevisionComparison: ancestry === 'throw' ? async () => { throw new Error('boom'); }
      : async (from) => ({ status: ancestry, behind_by: 0, merge_base_commit: { sha: from }, base_commit: { sha: from } }),
  };
  const logs = []; const prompts = [];
  const provider = { limits: { maxTurns: 14 }, name: 'deepseek', fallbackName: null, canFallback: false,
    async run({ prompt }) {
      prompts.push(prompt);
      return { ok: true, errorKind: 'none', structured: { findings: [], complete: true,
        prior_findings: findings.map((f) => ({ id: f.id, ref: computeAssignmentRef(f, H2), verification: 'STILL_OPEN', note: 'still broken' })) }, meta: { provider: 'deepseek' } };
    } };
  const changed = ['a.js', 'b.js', 'c.js'];
  const run = () => runLiteReview({
    env: { TARGET_REPO: 'owner/repo', PR_NUMBER: '123', GITHUB_RUN_ID: '5', HEAD_SHA: H2 }, github: gh, provider, scopePollMs: 0,
    log: (m) => logs.push(m),
    loadCtx: () => ({ changedFiles: changed, diffText: changed.map((f) => makeDiff(f, ['+1'])).join(''), ignoreText: '',
      revisionDelta: delta === undefined ? { fromSha: H1, toSha: H2, chunks: [chunk('a.js', ['+2'])] } : delta }),
  });
  return { run, logs, prompts, gh };
};
const scopeLog = (logs) => JSON.parse(logs.find((l) => l.startsWith('lite_scope ')).slice('lite_scope '.length));
const blocker = { id: 'F001', severity: 'P1', title: 'Bug', path: 'c.js', failure_path: 'fp', verification: 'OPEN', checked_head_sha: H1 };

test('runtime logs the exact selection reason; outstanding blocker outside delta survives an incremental run', async () => {
  const h = harness({ findings: [blocker] });
  const res = await h.run();
  assert.deepEqual(scopeLog(h.logs), { kind: 'incremental', reason: 'eligible: 1 delta file(s), 1 outstanding-blocker file(s) outside delta' });
  assert.equal(res.state.review.kind, 'incremental');
  assert.equal(res.state.coverage.files_total, 2);
  assert.equal(res.state.status, 'CHANGES_REQUESTED');
  assert.equal(res.state.findings.find((f) => f.id === 'F001').verification, 'STILL_OPEN');
  assert.ok(h.prompts[0].includes('c.js'));
});

test('runtime logs a reason for every no-incremental path and never silently falls back', async () => {
  const noCtx = harness({ findings: [], delta: null });
  await noCtx.run();
  assert.deepEqual(scopeLog(noCtx.logs), { kind: 'full', reason: 'revision context missing or empty' });

  const wrongFrom = harness({ findings: [], delta: { fromSha: '9'.repeat(40), toSha: H2, chunks: [chunk('a.js')] } });
  await wrongFrom.run();
  assert.equal(scopeLog(wrongFrom.logs).reason, 'revision context from_sha does not match prior state head');

  const wrongTo = harness({ findings: [], delta: { fromSha: H1, toSha: '9'.repeat(40), chunks: [chunk('a.js')] } });
  await wrongTo.run();
  assert.equal(scopeLog(wrongTo.logs).reason, 'revision context to_sha does not match current head');

  const diverged = harness({ findings: [], ancestry: 'diverged' });
  await diverged.run();
  assert.equal(scopeLog(diverged.logs).reason, 'prior HEAD is not an ancestor');

  const broken = harness({ findings: [], ancestry: 'throw' });
  await broken.run();
  assert.equal(scopeLog(broken.logs).reason, 'ancestry check unavailable');

  const partialBase = harness({ findings: [], priorOver: { coverage: { ...priorState([]).coverage, kind: 'partial', files_assigned: 2, files_unassigned: 1, bytes_unassigned: 10, unassigned_paths: ['c.js'] } } });
  const res = await partialBase.run();
  assert.equal(scopeLog(partialBase.logs).reason, 'prior coverage was partial');
  assert.equal(res.state.review.kind, 'full');
});

test('repeated incremental revisions chain from a valid full baseline; a partial result never becomes a baseline', async () => {
  const h = harness({ findings: [] });
  const first = (await h.run()).state;
  assert.equal(first.review.kind, 'incremental');
  const second = select({ priorState: { ...first, scope: { ...first.scope, merge_base_sha: BASE, requirements_sha256: REQ } } });
  assert.equal(second.kind, 'incremental');
  assert.equal(second.from_sha, H2);
  const partialInc = select({ priorState: { ...first, scope: { ...first.scope, requirements_sha256: REQ }, coverage: { ...first.coverage, kind: 'partial' } } });
  assert.equal(partialInc.kind, 'full');
  assert.equal(partialInc.reason, 'prior coverage was partial');
});

test('full-scope coverage count: current concluded full reviews must match scope; incremental and stale are unaffected', () => {
  const mk = (over = {}, sc = {}) => priorState([], { scope: { ...priorState([]).scope, requirements_sha256: REQ, ...sc }, ...over });
  assert.equal(fullScopeCountError(mk()), null);
  assert.match(fullScopeCountError(mk({}, { total_files: 5 })), /does not match/);
  assert.match(fullScopeCountError(mk({}, { total_files: 5, skipped_files: 1 })), /does not match/);
  assert.equal(fullScopeCountError(mk({ review: { kind: 'incremental', from_sha: H1 } }, { total_files: 50 })), null);
  assert.equal(fullScopeCountError({ ...mk({}, { total_files: 9 }), status: 'IN_PROGRESS' }), null);

  const ev = (state, over = {}) => evaluateV3Comment({ repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: BASE, currentRequirementsSha256: REQ,
    authorLogin: BOT, authorType: 'Bot', body: renderV3Comment(state), ...over });
  assert.equal(ev(mk()).decision, 'READY');
  assert.deepEqual([ev(mk({}, { total_files: 5 })).decision, ev(mk({}, { total_files: 5 })).fatal], ['WAIT', true]);
  // stale scope stays a non-fatal WAIT even with the old inconsistent counts
  assert.equal(ev(mk({}, { total_files: 5 }), { currentMergeBase: '4'.repeat(40) }).fatal, false);
});

test('a reused or planned conclusion with inconsistent counts is rerun, never reused', async () => {
  const pr = { state: 'open', draft: false, head_sha: H1, base_sha: BASE, title: 'T', body: 'B' };
  const { requirements_sha256 } = extractRequirementsAndEvidence(pr, H1);
  const mkGh = (total) => {
    const st = priorState([], { scope: { ...priorState([]).scope, requirements_sha256, total_files: total } });
    return { getPr: async () => pr, getMergeBase: async () => BASE, readRecords: async () => [{ id: '1', type: 'Bot', login: BOT, body: `${MARKER}\n\`\`\`json\n${JSON.stringify(st)}\n\`\`\`\n` }] };
  };
  const env = { TARGET_REPO: 'owner/repo', PR_NUMBER: '123', HEAD_SHA: H1 };
  assert.equal((await planLiteReview({ env, github: mkGh(3), log() {} })).action, 'reuse');
  assert.equal((await planLiteReview({ env, github: mkGh(7), log() {} })).action, 'run');
});
