import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateAttempts, requirementsHash, revisionCandidates } from '../scripts/review-planning.mjs';
import { attemptLimit, validateState, renderComment, BOT_LOGIN } from '../scripts/review-contract.mjs';
import { makeScope } from '../scripts/review-engine.mjs';
import { MERGE_BASE, PR, REPO, fakeGithub, makeContext, model, review, scriptedProvider, sha } from './helpers/harness.mjs';

test('allocation is proportional, bounded and deterministic', () => {
  assert.deepEqual([0, 3, 8, 10, 25, 100].map(allocateAttempts), [30, 30, 32, 40, 90, 90]);
  assert.throws(() => allocateAttempts(-1), /Invalid/);
  assert.throws(() => allocateAttempts(1.5), /Invalid/);
});

test('legacy #249-like capacity stop preserves spent calls and can finish under its workload allocation', async () => {
  const gh = fakeGithub();
  const names = Array.from({ length: 10 }, (_, i) => `src/f${i}.js`);
  const ctx = makeContext(names, { bigDiff: names });
  const seed = { schema_version: 2, repo: REPO, pr_number: PR, head_sha: gh.head,
    status: 'STOPPED', stop_code: 'capacity', reason: '35 files still to review', completed_rounds: 2,
    completed_head_sha: sha('a'), attempts_used: 29, stalled_attempts: 0,
    scope: makeScope({ mergeBase: MERGE_BASE, files: names }), reviewed_files: [], findings: [], updated_at: new Date(0).toISOString() };
  gh.comments.push({ id: '1', login: BOT_LOGIN, type: 'Bot', source: 'issue', body: renderComment(seed) });
  const first = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  const paused = await review({ gh, provider: first, ctx });
  assert.equal(paused.status, 'IN_PROGRESS');
  assert.equal(gh.state_().state.attempt_budget, 40);
  assert.equal(gh.state_().state.attempts_used, 37);
  const second = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  const finished = await review({ gh, provider: second, ctx });
  assert.equal(finished.status, 'READY');
  const done = gh.state_().state;
  assert.equal(done.completed_rounds, 3);
  assert.equal(done.attempts_used, 39);
  assert.equal(attemptLimit(done), 40);
  assert.ok(validateState(done).ok);
  assert.ok(!validateState({ ...done, attempts_used: 41 }).ok);
  assert.ok(!validateState({ ...done, attempt_budget: 91 }).ok);
});

test('candidate planning never credits coverage from an incomplete or structurally changed comparison', () => {
  const files = ['src/a.js','src/b.js','docs/design.md'];
  const scope = makeScope({ mergeBase: MERGE_BASE, files });
  const requirements = requirementsHash({ title: 'Task', body: 'contract' });
  const baseline = { ...scope, head_sha: sha('a'), requirements_sha256: requirements };
  const comparison = { status: 'ahead', behind_by: 0, merge_base_commit: { sha: baseline.head_sha }, base_commit: { sha: baseline.head_sha }, files: [{filename: 'src/a.js',status: 'modified'}] };
  const args = { baseline, head: sha('b'), scope, files, requirements, comparison };
  assert.deepEqual(revisionCandidates(args).files, ['src/a.js']);
  assert.deepEqual(revisionCandidates({ ...args, findings: [{ severity: 'P2', path:'src/b.js' }] }).files, ['src/a.js','src/b.js']);
  assert.equal(revisionCandidates({ ...args, comparison: { ...comparison, status: 'diverged' } }).mode,'full');
  assert.equal(revisionCandidates({ ...args, comparison: { ...comparison, files: [{filename: 'src/a.js',status:'renamed'}] } }).mode,'full');
  assert.equal(revisionCandidates({ ...args, comparison: { ...comparison, files: [] } }).mode,'full');
  assert.equal(revisionCandidates({ ...args, requirements: requirementsHash({ title: 'Task', body: 'changed' }) }).mode,'full');
  assert.equal(revisionCandidates({ ...args, findings: [{ severity: 'P2', path: 'outside.js' }] }).mode,'full');
});
