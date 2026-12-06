import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { routeReviewCommand } from '../scripts/review.mjs';
import { BOT_LOGIN as V2_BOT, MARKER, renderComment } from '../scripts/review-contract.mjs';
import { SCHEMA_VERSION_V3, renderV3Comment } from '../scripts/review-lite-contract.mjs';
import { loadLiteContext } from '../scripts/review-lite.mjs';

const sha = (seed) => crypto.createHash('sha1').update(seed).digest('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

const REPO = 'Jiaze-Li/pr-bot';
const PR_NUM = 156;
const BASE_SHA = sha('base');
const MERGE_BASE = sha('merge-base');
const HEAD_1 = sha('head-1');
const HEAD_2 = sha('head-2');

function makeGithub({
  state = 'open',
  draft = false,
  headSha = HEAD_1,
  baseSha = BASE_SHA,
  mergeBaseSha = MERGE_BASE,
  title = 'Test PR',
  body = 'Fix bug',
  comments = [],
  comparison = null,
} = {}) {
  const stateObj = {
    headSha,
    comments: comments.map((c, idx) => ({ id: c.id ?? String(idx + 1), type: 'Bot', login: V2_BOT, ...c })),
    statuses: [],
    created: 0,
    patched: 0,
  };
  return {
    state: stateObj,
    async getPr() {
      return { state, draft, head_sha: stateObj.headSha, base_sha: baseSha, title, body };
    },
    async getMergeBase() {
      return mergeBaseSha;
    },
    async getRevisionComparison(from, to) {
      if (comparison) return comparison(from, to);
      return { status: 'ahead', behind_by: 0, base_commit: { sha: from }, merge_base_commit: { sha: from } };
    },
    async readRecords() {
      return stateObj.comments.map((c) => ({ ...c }));
    },
    async createComment(text) {
      const id = String(stateObj.comments.length + 10);
      stateObj.comments.push({ id, type: 'Bot', login: V2_BOT, body: text });
      stateObj.created += 1;
      return id;
    },
    async patchComment(id, text) {
      const target = stateObj.comments.find((c) => c.id === id);
      assert.ok(target, `comment ${id} not found`);
      target.body = text;
      stateObj.patched += 1;
    },
    async postStatus(targetHead, status) {
      stateObj.statuses.push({ head: targetHead, ...status });
    },
  };
}

function makeLiteV3State({ headSha = HEAD_1, status = 'READY', findings = [], title = 'Test PR', body = 'Fix bug' } = {}) {
  return {
    schema_version: SCHEMA_VERSION_V3,
    repo: REPO,
    pr_number: PR_NUM,
    head_sha: headSha,
    status,
    reason: status === 'READY' ? 'ok' : 'open blocker',
    scope: {
      merge_base_sha: MERGE_BASE,
      requirements_sha256: sha256(JSON.stringify([title, body])),
      requirements_truncated: false,
      files_sha256: sha256(JSON.stringify(['src/a.js'])),
      total_files: 1,
      skipped_files: 0,
    },
    review: { kind: 'full' },
    batches: { total: 1, usable: 1, partial: 0, failed: 0 },
    coverage: {
      kind: 'full',
      files_total: 1,
      files_assigned: 1,
      files_unassigned: 0,
      files_failed: 0,
      bytes_total: 20,
      bytes_unassigned: 0,
      unassigned_paths: [],
      failed_paths: [],
      not_examined_paths: [],
    },
    execution: { elapsed_seconds: 1, warnings: [] },
    evidence: { status: 'absent' },
    findings,
    run_id: '100',
    updated_at: '2026-12-06T00:00:00.000Z',
  };
}

function makeLegacyV2Comment({ headSha = HEAD_1, status = 'READY', findings = [] } = {}) {
  return renderComment({
    schema_version: 2,
    repo: REPO,
    pr_number: PR_NUM,
    head_sha: headSha,
    status,
    reason: 'legacy state',
    scope: { merge_base_sha: MERGE_BASE, requirements_sha256: sha256(JSON.stringify(['Test PR', 'Fix bug'])), files_sha256: sha256('[]') },
    round: 1,
    attempts_used: 1,
    consecutive_failures: 0,
    stalled_attempts: 0,
    completed_baseline: { head_sha: headSha, merge_base_sha: MERGE_BASE, requirements_sha256: sha256(JSON.stringify(['Test PR', 'Fix bug'])), round: 1 },
    findings,
    updated_at: '2026-12-06T00:00:00.000Z',
  });
}

test('empty REVIEW_LITE_TARGETS preserves legacy routing', async () => {
  const github = makeGithub();
  const plan = await routeReviewCommand({
    mode: 'plan',
    env: { TARGET_REPO: REPO, PR_NUMBER: String(PR_NUM), HEAD_SHA: HEAD_1, REVIEW_LITE_TARGETS: '' },
    github,
  });
  assert.equal(plan.engine, 'legacy');
  assert.equal(plan.action, 'run');
  assert.equal(plan.run, true);
});

test('selector supports exact, repository-wide, and !exclusion targets', async () => {
  const baseEnv = { TARGET_REPO: REPO, PR_NUMBER: String(PR_NUM), HEAD_SHA: HEAD_1 };

  const exact = await routeReviewCommand({ mode: 'plan', env: { ...baseEnv, REVIEW_LITE_TARGETS: `${REPO}#${PR_NUM}` }, github: makeGithub() });
  assert.equal(exact.engine, 'lite');

  const wild = await routeReviewCommand({ mode: 'plan', env: { ...baseEnv, REVIEW_LITE_TARGETS: `${REPO}#*` }, github: makeGithub() });
  assert.equal(wild.engine, 'lite');

  const excluded = await routeReviewCommand({ mode: 'plan', env: { ...baseEnv, REVIEW_LITE_TARGETS: `${REPO}#* !${REPO}#${PR_NUM}` }, github: makeGithub() });
  assert.equal(excluded.engine, 'legacy');
});

test('legacy v2 open blockers and malformed state fall back to legacy even when targeted', async () => {
  const openBlockerBody = makeLegacyV2Comment({
    status: 'CHANGES_REQUESTED',
    findings: [{ id: 'F1', severity: 'P1', title: 'bug', path: 'a.js', verification: 'OPEN' }],
  });
  const ghOpen = makeGithub({ comments: [{ body: openBlockerBody }] });
  const planOpen = await routeReviewCommand({
    mode: 'plan',
    env: { TARGET_REPO: REPO, PR_NUMBER: String(PR_NUM), HEAD_SHA: HEAD_1, REVIEW_LITE_TARGETS: `${REPO}#*` },
    github: ghOpen,
  });
  assert.equal(planOpen.engine, 'legacy');

  const malformedBody = `${MARKER}\n\`\`\`json\n{not-json\n\`\`\`\n`;
  const ghBad = makeGithub({ comments: [{ body: malformedBody }] });
  const planBad = await routeReviewCommand({
    mode: 'plan',
    env: { TARGET_REPO: REPO, PR_NUMBER: String(PR_NUM), HEAD_SHA: HEAD_1, REVIEW_LITE_TARGETS: `${REPO}#*` },
    github: ghBad,
  });
  assert.equal(planBad.engine, 'legacy');
});

test('selected legacy continuation runs as ordinary Lite trigger without dispatching continuation', async () => {
  const github = makeGithub();
  const env = {
    TARGET_REPO: REPO,
    PR_NUMBER: String(PR_NUM),
    HEAD_SHA: HEAD_1,
    CONTINUATION_ATTEMPT: '2',
    REVIEW_LITE_TARGETS: `${REPO}#${PR_NUM}`,
  };
  const plan = await routeReviewCommand({ mode: 'plan', env, github });
  assert.equal(plan.engine, 'lite');
  assert.equal(plan.run, true);

  let modelCalls = 0;
  const run = await routeReviewCommand({
    mode: 'run',
    env: { ...env, REVIEW_ENGINE: plan.engine },
    github,
    createLiteProv: async () => ({
      limits: { maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 60000 },
      contextRoot: '.',
      name: 'deepseek',
      fallbackName: null,
      canFallback: false,
      preflight() {},
      async run() {
        modelCalls += 1;
        return { ok: true, errorKind: 'none', structured: { findings: [], prior_findings: [], complete: true }, meta: { provider: 'deepseek' } };
      },
    }),
    loadLiteCtx: () => ({
      headSha: HEAD_1,
      mergeBase: MERGE_BASE,
      changedFiles: ['src/a.js'],
      diffText: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n',
      ignoreText: '',
    }),
  });
  assert.equal(run.engine, 'lite');
  assert.equal(run.action, 'concluded');
  assert.equal(run.continuationAttempt, undefined);
  assert.equal(modelCalls, 1);

  const cont = await routeReviewCommand({ mode: 'continue', env: { ...env, REVIEW_ENGINE: 'lite' }, github });
  assert.equal(cont.action, 'skip');
});

test('no-work reuse and draft skip require neither checkout nor provider credentials', async () => {
  const v3Comment = renderV3Comment(makeLiteV3State({ headSha: HEAD_1, status: 'READY' }));
  const ghReuse = makeGithub({ comments: [{ body: v3Comment }] });
  const env = {
    TARGET_REPO: REPO,
    PR_NUMBER: String(PR_NUM),
    HEAD_SHA: HEAD_1,
    REVIEW_LITE_TARGETS: `${REPO}#${PR_NUM}`,
  };

  const plan = await routeReviewCommand({ mode: 'plan', env, github: ghReuse });
  assert.equal(plan.engine, 'lite');
  assert.equal(plan.action, 'reuse');
  assert.equal(plan.run, false);

  let preflightCalled = false;
  let loadCtxCalled = false;
  const run = await routeReviewCommand({
    mode: 'run',
    env: { ...env, REVIEW_ENGINE: 'lite' },
    github: ghReuse,
    createLiteProv: async () => ({
      limits: { maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 60000 },
      contextRoot: '/nonexistent',
      preflight() { preflightCalled = true; throw new Error('missing credentials'); },
    }),
    loadLiteCtx: () => { loadCtxCalled = true; throw new Error('missing checkout'); },
  });
  assert.equal(run.action, 'reuse');
  assert.equal(preflightCalled, false);
  assert.equal(loadCtxCalled, false);

  const ghDraft = makeGithub({ draft: true });
  const draftPlan = await routeReviewCommand({ mode: 'plan', env, github: ghDraft });
  assert.equal(draftPlan.action, 'noop');
  assert.equal(draftPlan.run, false);
});

test('stale HEAD skips without modifying current HEAD comment or status, and closes pending old status if IN_PROGRESS', async () => {
  const oldInProgress = renderV3Comment(makeLiteV3State({ headSha: HEAD_1, status: 'IN_PROGRESS' }));
  const github = makeGithub({ headSha: HEAD_2, comments: [{ body: oldInProgress }] });
  const env = {
    TARGET_REPO: REPO,
    PR_NUMBER: String(PR_NUM),
    HEAD_SHA: HEAD_1,
    REVIEW_LITE_TARGETS: `${REPO}#${PR_NUM}`,
  };

  const plan = await routeReviewCommand({ mode: 'plan', env, github });
  assert.equal(plan.action, 'skip');
  assert.equal(plan.run, false);

  const run = await routeReviewCommand({
    mode: 'run',
    env: { ...env, REVIEW_ENGINE: 'lite' },
    github,
    createLiteProv: async () => ({ preflight() { throw new Error('must not preflight'); } }),
    loadLiteCtx: () => { throw new Error('must not loadCtx'); },
  });
  assert.equal(run.action, 'skip');
  assert.equal(github.state.patched, 0);
  assert.equal(github.state.created, 0);
  assert.deepEqual(github.state.statuses.map((s) => ({ head: s.head, state: s.state })), [{ head: HEAD_1, state: 'error' }]);
});

test('incremental preparation, partial READY, and known-blocker preservation work across real plan -> context -> run -> publish', async () => {
  const priorBlocker = {
    id: 'B1',
    severity: 'P1',
    title: 'Prior bug',
    path: 'src/a.js',
    failure_path: 'null deref',
    verification: 'OPEN',
    checked_head_sha: HEAD_1,
  };
  const priorBody = renderV3Comment(makeLiteV3State({ headSha: HEAD_1, status: 'CHANGES_REQUESTED', findings: [priorBlocker] }));
  const github = makeGithub({ headSha: HEAD_2, comments: [{ body: priorBody }] });
  const env = {
    TARGET_REPO: REPO,
    PR_NUMBER: String(PR_NUM),
    HEAD_SHA: HEAD_2,
    REVIEW_LITE_TARGETS: `${REPO}#${PR_NUM}`,
    REVIEW_MAX_TURNS: '9',
    REVIEW_PARALLELISM: '2',
  };

  const plan = await routeReviewCommand({ mode: 'plan', env, github });
  assert.equal(plan.engine, 'lite');
  assert.equal(plan.run, true);
  assert.equal(plan.revisionBase, HEAD_1);

  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-lite-ctx-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'pr.json'), JSON.stringify({ headRefOid: HEAD_2 }));
    fs.writeFileSync(path.join(tmpDir, 'merge-base.txt'), `${MERGE_BASE}\n`);
    fs.writeFileSync(path.join(tmpDir, 'changed-files.txt'), 'src/a.js\nsrc/b.js\nsrc/c.js\n');
    fs.writeFileSync(path.join(tmpDir, 'pr.diff'), [
      'diff --git a/src/a.js b/src/a.js',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1 +1 @@',
      '-a',
      '+a2',
      'diff --git a/src/b.js b/src/b.js',
      '--- a/src/b.js',
      '+++ b/src/b.js',
      '@@ -1 +1 @@',
      '-b',
      '+b2',
      'diff --git a/src/c.js b/src/c.js',
      '--- a/src/c.js',
      '+++ b/src/c.js',
      '@@ -1 +1 @@',
      '-c',
      '+c2',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmpDir, 'revision-range.txt'), `${HEAD_1} ${HEAD_2}\n`);
    fs.writeFileSync(path.join(tmpDir, 'revision.diff'), [
      'diff --git a/src/b.js b/src/b.js',
      '--- a/src/b.js',
      '+++ b/src/b.js',
      '@@ -1 +1 @@',
      '-b',
      '+b2',
      'diff --git a/src/c.js b/src/c.js',
      '--- a/src/c.js',
      '+++ b/src/c.js',
      '@@ -1 +1 @@',
      '-c',
      '+c2',
      '',
    ].join('\n'));

    let capturedPrompt = '';
    const run = await routeReviewCommand({
      mode: 'run',
      env: { ...env, REVIEW_ENGINE: 'lite' },
      github,
      createLiteProv: async () => ({
        limits: { maxTurns: 9, maxBudgetUsd: 0.5, timeoutMs: 60000 },
        contextRoot: tmpDir,
        name: 'deepseek',
        fallbackName: null,
        canFallback: false,
        preflight() {},
        async run({ prompt }) {
          capturedPrompt = prompt;
          return {
            ok: true,
            errorKind: 'none',
            structured: {
              findings: [],
              prior_findings: [{ id: 'B1', verification: 'FIXED', note: 'verified fixed' }],
              complete: false,
              not_examined: ['src/c.js'],
            },
            meta: { provider: 'deepseek' },
          };
        },
      }),
      loadLiteCtx: () => loadLiteContext({ contextRoot: tmpDir }),
    });

    assert.equal(run.action, 'concluded', JSON.stringify(run.state));
    assert.equal(run.state.review.kind, 'incremental');
    assert.equal(run.state.review.from_sha, HEAD_1);
    assert.equal(run.state.status, 'READY');
    assert.equal(run.state.coverage.kind, 'partial');
    assert.deepEqual(run.state.coverage.not_examined_paths, ['src/c.js']);
    assert.equal(run.state.findings.find((f) => f.id === 'B1')?.verification, 'FIXED');
    assert.match(capturedPrompt, /max 9 turns/);
    assert.equal(github.state.statuses.at(-1)?.state, 'success');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('failure and cancellation routing publish Lite STOPPED/error without touching concluded states', async () => {
  const inProg = renderV3Comment(makeLiteV3State({ headSha: HEAD_1, status: 'IN_PROGRESS' }));
  const ghInProg = makeGithub({ headSha: HEAD_1, comments: [{ body: inProg }] });
  const env = {
    TARGET_REPO: REPO,
    PR_NUMBER: String(PR_NUM),
    HEAD_SHA: HEAD_1,
    REVIEW_ENGINE: 'lite',
    WORKFLOW_OUTCOME: 'cancelled',
  };

  const aborted = await routeReviewCommand({ mode: 'abort-continuation', env, github: ghInProg });
  assert.equal(aborted.action, 'stopped');
  assert.equal(aborted.state.status, 'STOPPED');
  assert.equal(aborted.state.stop_code, 'execution_failed');
  assert.equal(ghInProg.state.statuses.at(-1)?.state, 'error');

  const ready = renderV3Comment(makeLiteV3State({ headSha: HEAD_1, status: 'READY' }));
  const ghReady = makeGithub({ headSha: HEAD_1, comments: [{ body: ready }] });
  const noop = await routeReviewCommand({ mode: 'abort-continuation', env, github: ghReady });
  assert.equal(noop.action, 'noop');
  assert.equal(ghReady.state.patched, 0);

  const ghFresh = makeGithub({ headSha: HEAD_1 });
  const errOnly = await routeReviewCommand({ mode: 'abort-continuation', env: { ...env, WORKFLOW_OUTCOME: 'failure' }, github: ghFresh });
  assert.equal(errOnly.action, 'error_status');
  assert.equal(ghFresh.state.statuses.at(-1)?.state, 'error');
});

test('run rejects engine mismatch between plan and run before model call or write', async () => {
  const openBlockerBody = makeLegacyV2Comment({
    status: 'CHANGES_REQUESTED',
    findings: [{ id: 'F1', severity: 'P1', title: 'bug', path: 'a.js', verification: 'OPEN' }],
  });
  const github = makeGithub({ comments: [{ body: openBlockerBody }] });
  let providerCalled = false;
  await assert.rejects(
    () => routeReviewCommand({
      mode: 'run',
      env: { TARGET_REPO: REPO, PR_NUMBER: String(PR_NUM), HEAD_SHA: HEAD_1, REVIEW_LITE_TARGETS: `${REPO}#*`, REVIEW_ENGINE: 'lite' },
      github,
      createLiteProv: async () => { providerCalled = true; return {}; },
    }),
    /review engine changed between plan \(lite\) and run \(legacy\)/,
  );
  assert.equal(providerCalled, false);
  assert.equal(github.state.created, 0);
  assert.equal(github.state.patched, 0);
});

test('workflow YAML wires single-entry REVIEW_LITE_TARGETS, REVIEW_ENGINE, and failure/cancellation routing', () => {
  const yml = fs.readFileSync('.github/workflows/review.yml', 'utf8');
  assert.match(yml, /REVIEW_LITE_TARGETS:\s*\$\{\{\s*vars\.REVIEW_LITE_TARGETS\s*\}\}/);
  assert.match(yml, /REVIEW_ENGINE:\s*\$\{\{\s*steps\.plan\.outputs\.engine\s*\}\}/);
  assert.match(yml, /\(failure\(\)\s*\|\|\s*cancelled\(\)\).*steps\.plan\.outputs\.engine == 'lite'/);
  assert.match(yml, /WORKFLOW_OUTCOME:\s*\$\{\{\s*job\.status\s*\}\}/);
});
