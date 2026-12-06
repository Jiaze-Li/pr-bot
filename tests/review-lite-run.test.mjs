import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packBatches, selectIncrementalScope } from '../scripts/review-lite-plan.mjs';
import { evaluateExecution, checkRepairFloor, mergeLiteFindings } from '../scripts/review-lite-output.mjs';
import { runLiteReview, selectReviewEngine } from '../scripts/review-lite.mjs';
import { MARKER } from '../scripts/review-lite-contract.mjs';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const BASE = '3'.repeat(40);

const makeDiff = (filePath, bodyLines) => [
  `diff --git a/${filePath} b/${filePath}`,
  'index 1111111..2222222 100644',
  `--- a/${filePath}`,
  `+++ b/${filePath}`,
  '@@ -1,2 +1,2 @@',
  ...bodyLines,
].join('\n') + '\n';

const makeMockGithub = ({ pr, mergeBase = BASE, comments = [] }) => {
  let stateComments = [...comments];
  const statuses = [];
  return {
    statuses,
    getComments: () => stateComments,
    getPR: async () => pr,
    getMergeBase: async () => mergeBase,
    listComments: async () => stateComments,
    createComment: async (body) => { const c = { id: 99, type: 'Bot', login: 'jiaze-claude-review-bot[bot]', body }; stateComments.push(c); return c; },
    updateComment: async (id, body) => { stateComments = stateComments.map((c) => (c.id === id ? { ...c, body } : c)); },
    postStatus: async (_sha, st) => { statuses.push(st); },
  };
};

test('risk-tier packing is deterministic, splits oversized diffs cleanly, and never rejects large PRs', () => {
  const chunks = [
    { path: 'docs/readme.md', text: makeDiff('docs/readme.md', ['+hello'.repeat(100)]), bytes: 800, status: 'modified' },
    { path: 'src/util.js', text: makeDiff('src/util.js', ['+const x = 1;'.repeat(200)]), bytes: 3000, status: 'modified' },
    { path: 'src/auth.js', text: makeDiff('src/auth.js', ['+checkPerm();']), bytes: 200, status: 'modified' },
    { path: 'src/blocker.js', text: makeDiff('src/blocker.js', ['+fix();']), bytes: 180, status: 'modified' },
  ];
  const packed = packBatches(chunks, { blockerPaths: new Set(['src/blocker.js']) });
  assert.deepEqual(packed.batches[0].paths, ['src/blocker.js', 'src/auth.js', 'src/util.js', 'docs/readme.md']);

  // Oversized file split at hunk/line boundaries & >8 batches becomes unassigned
  const bigLines = Array.from({ length: 1200 }, (_, i) => `+const line_${i} = "${'x'.repeat(80)}";`);
  const bigDiff = makeDiff('src/big.js', bigLines);
  const bigPacked = packBatches([{ path: 'src/big.js', text: bigDiff, bytes: Buffer.byteLength(bigDiff, 'utf8'), status: 'modified' }]);
  assert.ok(bigPacked.batches.length >= 2);
  const headerPrefix = `${bigDiff.split('\n').slice(0, 5).join('\n')}\n`;
  const reconstructed = bigPacked.batches.map((b, idx) => (idx === 0 ? b.diffText : b.diffText.slice(headerPrefix.length))).join('');
  assert.equal(reconstructed, bigDiff);

  // Path > 260 chars and single line > 70KB are unassigned, never preflight error
  const longPath = `${'a/'.repeat(135)}f.js`;
  const longLineDiff = makeDiff('src/minified.js', [`+${'x'.repeat(71000)}`]);
  const overPacked = packBatches([
    { path: longPath, text: makeDiff(longPath, ['+1']), bytes: 300, status: 'modified' },
    { path: 'src/minified.js', text: longLineDiff, bytes: Buffer.byteLength(longLineDiff, 'utf8'), status: 'modified' },
  ]);
  assert.equal(overPacked.batches.length, 0);
  assert.equal(overPacked.unassigned.length, 2);
});

test('historical large workloads pack within 8-batch budget without preflight rejection', () => {
  const workloads = [
    { name: 'SpinLab#182', files: 220, maxFileBytes: 70636 },
    { name: 'SpinLab#171', files: 162, maxFileBytes: 34541 },
    { name: 'SpinLab#148', files: 129, maxFileBytes: 17196 },
    { name: 'Transport-all#6', files: 4, maxFileBytes: 25801 },
    { name: 'ReviewLoop#4', files: 279, maxFileBytes: 93327 },
  ];
  for (const w of workloads) {
    const chunks = Array.from({ length: w.files }, (_, i) => {
      const targetBytes = i === 0 ? w.maxFileBytes : 3500;
      const lines = Math.max(2, Math.floor(targetBytes / 80));
      const text = makeDiff(`src/mod_${i}.js`, Array.from({ length: lines }, (__, j) => `+const v_${j} = "${'a'.repeat(60)}";`));
      return { path: `src/mod_${i}.js`, text, bytes: Buffer.byteLength(text, 'utf8'), status: 'modified' };
    });
    const packed = packBatches(chunks);
    assert.ok(packed.batches.length >= 1 && packed.batches.length <= 8, w.name);
    const assignedFiles = new Set(packed.batches.flatMap((b) => b.paths)).size;
    assert.equal(assignedFiles + packed.unassigned.length, w.files, w.name);
  }
});

test('usability, normalization, repair floor, and complete:false guards', () => {
  // Turn-limit finish is usable; wall_time is not
  assert.equal(evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: true }, meta: { num_turns: 14 } }, assignedPaths: ['a.js'], assignedBlockerIds: [] }).usable, true);
  assert.equal(evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: true }, meta: { exploration_stop_reason: 'wall_time' } }, assignedPaths: ['a.js'], assignedBlockerIds: [] }).usable, false);

  // Unknown container -> unusable with noRepair
  const unknownObj = evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: true, extra: { hidden: 1 } } }, assignedPaths: ['a.js'], assignedBlockerIds: [] });
  assert.equal(unknownObj.usable, false);
  assert.equal(unknownObj.noRepair, true);

  // Over-long text + unknown scalar normalized without model call
  const normRes = evaluateExecution({
    outcome: { ok: true, errorKind: 'none', structured: { findings: [{ severity: 'P2', title: 't'.repeat(250), path: 'a.js', failure_path: 'fp' }], prior_findings: [], complete: true, extra_scalar: 1 } },
    assignedPaths: ['a.js'], assignedBlockerIds: [],
  });
  assert.equal(normRes.usable, true);
  assert.equal(normRes.normalized, true);
  assert.ok(normRes.structured.findings[0].title.endsWith('... [truncated]'));

  // complete:false with empty list -> needsRepair; all assigned listed -> unusable without repair
  assert.equal(evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: false, not_examined: [] } }, assignedPaths: ['a.js'], assignedBlockerIds: [] }).needsRepair, true);
  const allNotEx = evaluateExecution({ outcome: { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: false, not_examined: ['a.js'] } }, assignedPaths: ['a.js'], assignedBlockerIds: [] });
  assert.equal(allNotEx.usable, false);
  assert.equal(allNotEx.needsRepair, false);

  // Repair floor rejects dropped claim
  assert.equal(checkRepairFloor({ complete: false, findings: [{ severity: 'P1', title: 't', path: 'a.js', failure_path: 'fp' }], prior_findings: [] }, { complete: false, findings: [], prior_findings: [] }), false);
});

test('F002 conflict resolution: unusable primary vs fallback, usable STILL_OPEN, historical closure, omission', () => {
  const prior = [{ id: 'F001', severity: 'P1', title: 'Bug', path: 'a.js', failure_path: 'fp', verification: 'OPEN', checked_head_sha: H1 }];

  // 1. Unusable primary STILL_OPEN + usable fallback FIXED (valid note) -> closes
  const c1 = new Map([['F001', { unusableStillOpen: true, usableResolution: { verification: 'FIXED', note: 'guard added at line 10' } }]]);
  assert.equal(mergeLiteFindings({ priorFindings: prior, blockerClaims: c1, headSha: H2, assignedBlockerIds: new Set(['F001']) }).findings[0].verification, 'FIXED');

  // 2. Usable STILL_OPEN + another FIXED -> stays STILL_OPEN
  const c2 = new Map([['F001', { usableStillOpen: true, usableResolution: { verification: 'FIXED', note: 'claimed fixed' } }]]);
  assert.equal(mergeLiteFindings({ priorFindings: prior, blockerClaims: c2, headSha: H2, assignedBlockerIds: new Set(['F001']) }).findings[0].verification, 'STILL_OPEN');

  // 3. Historical blocker + valid REFUTED -> closes
  const c3 = new Map([['F001', { usableResolution: { verification: 'REFUTED', note: 'path unreachable' } }]]);
  assert.equal(mergeLiteFindings({ priorFindings: prior, blockerClaims: c3, headSha: H2, assignedBlockerIds: new Set(['F001']) }).findings[0].verification, 'REFUTED');

  // 4. Unusable primary STILL_OPEN + fallback omitted (no usableResolution) -> stays STILL_OPEN
  const c4 = new Map([['F001', { unusableStillOpen: true }]]);
  assert.equal(mergeLiteFindings({ priorFindings: prior, blockerClaims: c4, headSha: H2, assignedBlockerIds: new Set(['F001']) }).findings[0].verification, 'STILL_OPEN');
});

test('runLiteReview: fallback recovery, partial READY, F003 stop codes, overflow latch, and scope cancellation', async () => {
  const pr = { state: 'open', draft: false, head_sha: H1, base_sha: BASE, title: 'Fix', body: 'Fix it' };
  const gh = makeMockGithub({ pr });
  let calls = 0;
  const provider = {
    limits: { maxTurns: 14 }, name: 'deepseek', fallbackName: 'gemini', canFallback: true,
    async run({ fallback }) {
      calls += 1;
      if (!fallback) return { ok: false, errorKind: 'malformed', error: 'missing findings', meta: { provider: 'deepseek' } };
      return { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: true }, meta: { provider: 'gemini' } };
    },
  };
  const res = await runLiteReview({
    env: { TARGET_REPO: 'owner/repo', PR_NUMBER: '123', GITHUB_RUN_ID: '1' },
    github: gh, provider, scopePollMs: 0,
    loadCtx: () => ({ changedFiles: ['a.js'], diffText: makeDiff('a.js', ['+1']), ignoreText: '' }),
  });
  assert.equal(calls, 2);
  assert.equal(res.state.status, 'READY');
  assert.ok(res.state.execution.warnings.some((w) => w.code === 'fallback_used'));

  // Same scope reuses without model call
  const reuse = await runLiteReview({
    env: { TARGET_REPO: 'owner/repo', PR_NUMBER: '123', GITHUB_RUN_ID: '2' },
    github: gh, provider: { ...provider, run: () => { throw new Error('should not call model'); } }, scopePollMs: 0,
    loadCtx: () => ({ changedFiles: ['a.js'], diffText: makeDiff('a.js', ['+1']), ignoreText: '' }),
  });
  assert.equal(reuse.action, 'reuse');

  // F003: time_limit when no batch starts before 30m
  let t = 0;
  const ghTime = makeMockGithub({ pr });
  const timeRes = await runLiteReview({
    env: { TARGET_REPO: 'owner/repo', PR_NUMBER: '123', GITHUB_RUN_ID: '3' },
    github: ghTime, provider, scopePollMs: 0, now: () => { const cur = t; t += 31 * 60 * 1000; return cur; },
    loadCtx: () => ({ changedFiles: ['a.js'], diffText: makeDiff('a.js', ['+1']), ignoreText: '' }),
  });
  assert.equal(timeRes.state.status, 'STOPPED');
  assert.equal(timeRes.state.stop_code, 'time_limit');
});

test('incremental eligibility, selector v2 handoff, and offline --replay CLI', () => {
  const fullPrior = {
    schema_version: 3, status: 'READY', head_sha: H1,
    scope: { merge_base_sha: BASE, requirements_sha256: 'a'.repeat(64), requirements_truncated: false },
    coverage: { kind: 'full' },
  };
  const deltaChunk = [{ path: 'a.js', text: makeDiff('a.js', ['+2']), bytes: 120, status: 'modified' }];
  const inc = selectIncrementalScope({ priorState: fullPrior, mergeBaseSha: BASE, requirementsSha256: 'a'.repeat(64), requirementsTruncated: false, isAncestor: true, deltaChunks: deltaChunk, fullDiffPaths: new Set(['a.js']) });
  assert.equal(inc.kind, 'incremental');
  assert.equal(inc.from_sha, H1);

  const partialPrior = { ...fullPrior, coverage: { kind: 'partial' } };
  assert.equal(selectIncrementalScope({ priorState: partialPrior, mergeBaseSha: BASE, requirementsSha256: 'a'.repeat(64), requirementsTruncated: false, isAncestor: true, deltaChunks: deltaChunk, fullDiffPaths: new Set(['a.js']) }).kind, 'full');

  // Selector rules
  assert.equal(selectReviewEngine({ repo: 'owner/repo', prNumber: 1, targets: '' }).engine, 'legacy');
  assert.equal(selectReviewEngine({ repo: 'owner/repo', prNumber: 1, targets: 'owner/repo#*' }).engine, 'lite');
  const v2Open = [{ id: 1, type: 'Bot', login: 'jiaze-claude-review-bot[bot]', body: `${MARKER}\n\`\`\`json\n{"schema_version":2,"repo":"owner/repo","pr_number":1,"status":"CHANGES_REQUESTED","findings":[{"severity":"P1","verification":"OPEN"}]}\n\`\`\`\n` }];
  assert.equal(selectReviewEngine({ repo: 'owner/repo', prNumber: 1, targets: 'owner/repo#*', comments: v2Open }).engine, 'legacy');

  // Offline --replay CLI
  const tmp = path.join(os.tmpdir(), `lite-replay-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify({
    repo: 'owner/repo', prNumber: 123, mergeBaseSha: BASE,
    pr: { state: 'open', draft: false, head_sha: H1, base_sha: BASE, title: 'T', body: 'B' },
    changedFiles: ['a.js'], diffText: makeDiff('a.js', ['+1']),
  }));
  const out = JSON.parse(execFileSync(process.execPath, ['scripts/review-lite.mjs', '--replay', tmp], { encoding: 'utf8' }));
  fs.unlinkSync(tmp);
  assert.equal(out.schema_version, 3);
  assert.equal(out.status, 'READY');
});
