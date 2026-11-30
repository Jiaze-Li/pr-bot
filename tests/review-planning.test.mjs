import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateAttempts, requirementsHash, revisionCandidates } from '../scripts/review-planning.mjs';
import { attemptLimit, validateState, renderComment, BOT_LOGIN } from '../scripts/review-contract.mjs';
import { makeScope, countBatches, planBatches, BATCH_LIMITS } from '../scripts/review-engine.mjs';
import { createGithubClient, loadContext } from '../scripts/review.mjs';
import { MERGE_BASE, PR, REPO, fakeGithub, makeContext, contextFiles, model, review, scriptedProvider, sha } from './helpers/harness.mjs';

test('allocation is proportional, bounded and deterministic', () => {
  assert.deepEqual([0, 3, 8, 10, 25, 100].map(allocateAttempts), [30, 30, 32, 40, 90, 90]);
  assert.throws(() => allocateAttempts(-1), /Invalid/);
  assert.throws(() => allocateAttempts(1.5), /Invalid/);
});

test('legacy #249-like capacity stop preserves spent calls and can finish under its workload allocation', async () => {
  const gh = fakeGithub({ head: sha('b') });
  const names = Array.from({ length: 35 }, (_, i) => `src/f${String(i).padStart(2,'0')}.js`);
  const store = contextFiles(names);
  let i = 0;
  store['pr.diff'] = store['pr.diff'].replace(/\+changed\n/g, () => '+' + 'x'.repeat(i++ < 20 ? 17000 : 23000) + '\n');
  const ctx = () => loadContext({ contextRoot: 'unused', readFile: name => store[name] ?? '' });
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

// Contract-shaped regression, based on the observed first-page response from
// SpinLab #249: 6d00cea8...29aa7e5a (two commits, two changed files).
// With per_page=1, the first page contained both changed paths; the second page
// contained the remaining commit and no files. The mock exercises our transport
// and planner; the external API behavior is defined by GitHub's Compare docs.
test('Compare page 1 with per_page=1 retains changed paths from the entire revision', async () => {
  const old = sha('a'), head = sha('b');
  const files = ['src/a.js', 'src/b.js', 'src/c.js'];
  const scope = makeScope({ mergeBase: MERGE_BASE, files });
  const requirements = requirementsHash({ title: 'Task', body: 'contract' });
  const baseline = { ...scope, head_sha: old, requirements_sha256: requirements };
  const firstPage = {
    status: 'ahead', behind_by: 0, ahead_by: 2, total_commits: 2,
    base_commit: { sha: old }, merge_base_commit: { sha: old },
    commits: [{ sha: sha('c') }],
    files: [
      { filename: 'src/a.js', status: 'modified' },
      { filename: 'src/b.js', status: 'modified' },
    ],
  };
  const requests = [];
  const github = createGithubClient({
    target: REPO, prNumber: PR, token: 'test',
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method });
      return { ok: true, json: async () => firstPage };
    },
  });
  const comparison = await github.getRevisionComparison(old, head);
  assert.deepEqual(requests, [{ url: `https://api.github.com/repos/${REPO}/compare/${old}...${head}?per_page=1&page=1`, method: 'GET' }]);
  assert.equal(comparison.commits.length, 1);
  assert.equal(comparison.files.length, 2);
  const candidate = revisionCandidates({ baseline, head, scope, files, requirements, comparison });
  assert.equal(candidate.mode, 'revision');
  assert.deepEqual(candidate.changed, ['src/a.js', 'src/b.js']);
  assert.deepEqual(candidate.files, ['src/a.js', 'src/b.js']);
});

test('Compare missing file list or 300-file boundary forces full review', () => {
  const old = sha('a'), head = sha('b');
  const files = Array.from({ length: 301 }, (_, i) => `src/f${i}.js`);
  const scope = makeScope({ mergeBase: MERGE_BASE, files });
  const requirements = requirementsHash({ title: 'Task', body: 'contract' });
  const baseline = { ...scope, head_sha: old, requirements_sha256: requirements };
  const comparison = { status: 'ahead', behind_by: 0, base_commit: { sha: old }, merge_base_commit: { sha: old } };
  const args = { baseline, head, scope, files, requirements };
  assert.equal(revisionCandidates({ ...args, comparison }).mode, 'full');
  assert.equal(revisionCandidates({ ...args, comparison: { ...comparison, files: files.slice(0, 300).map(filename => ({ filename, status: 'modified' })) } }).mode, 'full');
});

const related = ['src/a.js','src/b.js','src/c.js','src/d.js'];
const compare = (old, paths = ['src/a.js']) => ({ status: 'ahead', behind_by: 0, base_commit: { sha: old }, merge_base_commit: { sha: old }, files: paths.map(filename => ({ filename, status: 'modified' })) });
const oldFinding = { severity: 'P2', title: 'Retry bug', path: 'src/a.js', failure_path: 'Retry loses the final record.' };
const prepare = async () => {
  const gh = fakeGithub(), ctx = makeContext(related);
  const first = scriptedProvider(c => model.ok({ assigned: c.assigned, findings: [oldFinding] }));
  assert.equal((await review({ gh, ctx, provider: first })).status, 'CHANGES_REQUESTED');
  const initial = gh.state_().state;
  assert.equal(initial.completed_baseline.review_kind, 'full');
  gh.head = sha('b');
  gh.getRevisionComparison = async () => compare(initial.head_sha);
  return { gh, ctx, initial };
};
const fixed = [{ id: 'F001', verification: 'FIXED', evidence: 'Current retry includes the final record.' }];
const impact = { reuse_safe: true, evidence: 'The retry change preserves the caller contract and all saved record invariants in src/b.js.', checked_paths: ['src/b.js'] };
test('revision completes using actual candidate coverage and related read-backed impact evidence', async () => {
  const { gh, ctx } = await prepare();
  const provider = scriptedProvider(c => {
    const out = model.ok({ assigned: c.assigned, prior: fixed, readPaths: ['src/b.js'] });
    out.structured.revision_impact = impact;
    return out;
  });
  assert.equal((await review({ gh, ctx, provider })).status, 'READY');
  assert.deepEqual(provider.calls.flatMap(c => c.assigned), ['src/a.js']);
  const done = gh.state_().state;
  assert.equal(done.completed_rounds, 2);
  assert.equal(done.completed_baseline.review_kind, 'revision');
  assert.equal(done.completed_baseline.revision_from_sha, sha('a'));
  assert.equal(done.completed_baseline.head_sha, sha('b'));
  assert.deepEqual(done.completed_baseline.reviewed_paths, ['src/a.js']);
  assert.ok(validateState(done).ok);
  assert.ok(!validateState({ ...done, completed_baseline: { ...done.completed_baseline, impact_evidence: '' } }).ok);
});
test('missing, uncertain or ungrounded impact never grants inherited coverage', async () => {
  for (const verdict of [undefined, { ...impact, reuse_safe: false }, impact]) {
    const { gh, ctx } = await prepare();
    const provider = scriptedProvider(c => {
      const out = model.ok({ assigned: c.assigned, prior: fixed });
      if (verdict) out.structured.revision_impact = verdict;
      return out;
    });
    assert.equal((await review({ gh, ctx, provider })).status, 'READY');
    assert.deepEqual([...new Set(provider.calls.flatMap(c => c.assigned))].sort(), related);
    assert.equal(gh.state_().state.completed_baseline.review_kind, 'full');
  }
});
test('changed requirements and structural revision force full review', async () => {
  for (const kind of ['requirements', 'structure', 'unavailable']) {
    const { gh, ctx } = await prepare();
    if (kind === 'requirements') {
      const get = gh.getPr.bind(gh);
      gh.getPr = async () => ({ ...await get(), body: 'Different requirements.' });
    }
    if (kind === 'structure') gh.getRevisionComparison = async () => ({ ...compare(sha('a')), files: [{ filename: 'src/a.js', status: 'renamed' }] });
    if (kind === 'unavailable') gh.getRevisionComparison = async () => { throw new Error('compare unavailable'); };
    const provider = scriptedProvider(c => model.ok({ assigned: c.assigned, prior: fixed }));
    assert.equal((await review({ gh, ctx, provider })).status, 'READY');
    assert.deepEqual([...new Set(provider.calls.flatMap(c => c.assigned))].sort(), related);
    assert.equal(gh.state_().state.completed_baseline.review_kind, 'full');
  }
});

test('an explicitly incomplete impact assessment cannot conclude a revision', async () => {
  const { gh, ctx } = await prepare();
  const provider = scriptedProvider(c => {
    const first = c.n === 1;
    const out = model.ok({ assigned: c.assigned, prior: fixed, readPaths: ['src/b.js'], complete: !first, unreviewed: first ? ['not-assigned.js'] : [] });
    if (first) out.structured.revision_impact = impact;
    return out;
  });
  assert.equal((await review({ gh, ctx, provider })).status, 'READY');
  assert.deepEqual([...new Set(provider.calls.flatMap(c => c.assigned))].sort(), related);
  assert.equal(gh.state_().state.completed_baseline.review_kind, 'full');
});
test('the original allocation survives a substantially larger later HEAD', async () => {
  const gh = fakeGithub();
  await review({ gh, ctx: makeContext(related), provider: scriptedProvider(c => model.ok({ assigned: c.assigned, findings: [oldFinding] })) });
  assert.equal(gh.state_().state.attempt_budget, 30);
  gh.head = sha('b');
  const names = Array.from({ length: 35 }, (_, i) => `src/g${i}.js`);
  const provider = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  assert.equal((await review({ gh, ctx: makeContext(names, { bigDiff: names }), provider })).status, 'STOPPED');
  assert.equal(provider.calls.length, 0);
  assert.equal(gh.state_().state.attempt_budget, 30);
  assert.equal(gh.state_().state.attempts_used, 1);
});


test('bounded packing recovers a 21/35 partial review with 37/40 calls spent, without extra budget', async () => {
  const gh = fakeGithub({ head: sha('b') });
  const names = Array.from({ length: 35 }, (_, i) => `src/f${String(i).padStart(2,'0')}.js`);
  const store = contextFiles(names);
  // Synthetic fragmentation: next-fit needs four batches; first-fit packs all fourteen in three.
  const sizes = [...Array(21).fill(100), 39000, 39000, 30000, 30000, 39000, 30000, ...Array(8).fill(100)];
  let i = 0;
  store['pr.diff'] = store['pr.diff'].replace(/\+changed\n/g, () => '+' + 'x'.repeat(sizes[i++]) + '\n');
  const ctx = () => loadContext({ contextRoot: 'unused', readFile: name => store[name] ?? '' });
  const actual = ctx(), remaining = names.slice(21);
  const planned = planBatches({ remaining, bytesOf: path => actual.byPath.get(path).bytes });
  assert.equal(planned.length, 3);
  assert.equal(countBatches({ files: remaining, bytesOf: path => actual.byPath.get(path).bytes }), 3);
  assert.deepEqual(planned.flat().sort(), remaining);
  assert.ok(planned.every(batch => batch.length <= BATCH_LIMITS.maxFiles && batch.reduce((n,path) => n + actual.byPath.get(path).bytes, 0) <= BATCH_LIMITS.targetBytes));
  const seed = { schema_version: 2, repo: REPO, pr_number: PR, head_sha: gh.head, status: 'STOPPED', stop_code: 'capacity', reason: 'old plan needs four',
    completed_rounds: 2, completed_head_sha: sha('a'), attempts_used: 37, attempt_budget: 40, stalled_attempts: 1,
    scope: { ...actual.scope, requirements_sha256: requirementsHash(await gh.getPr()) }, reviewed_files: names.slice(0,21), findings: [], updated_at: new Date(0).toISOString() };
  gh.comments.push({ id: '1', login: BOT_LOGIN, type: 'Bot', source: 'issue', body: renderComment(seed) });
  const provider = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  const result = await review({ gh, ctx, provider });
  assert.equal(result.status, 'READY');
  assert.equal(gh.state_().state.attempts_used, 40);
  assert.equal(gh.state_().state.attempt_budget, 40);
  assert.equal(gh.state_().state.completed_rounds, 3);
  assert.deepEqual(provider.calls.flatMap(c => c.assigned).sort(), remaining);
});

test('packing honors file count, Read limits and isolated oversized diffs', () => {
  const remaining = ['src/a.js','src/b.js','src/c.js','src/d.js','tests/z.js'];
  const sizes = { 'src/a.js': 90000, 'src/b.js': 25000, 'src/c.js': 20000, 'src/d.js': 20000, 'tests/z.js': 1000 };
  const reads = { 'src/a.js': 4, 'src/b.js': 2, 'src/c.js': 2, 'src/d.js': 2, 'tests/z.js': 0 };
  const batches = planBatches({ remaining, bytesOf: f => sizes[f], readsOf: f => reads[f], maxReads: 4 });
  assert.deepEqual(batches[0], ['src/a.js']);
  assert.deepEqual(batches.flat().sort(), [...remaining].sort());
  for (const batch of batches) {
    assert.ok(batch.length <= BATCH_LIMITS.maxFiles);
    assert.ok(batch.reduce((n,f) => n + reads[f], 0) <= 4);
    if (!batch.includes('src/a.js')) assert.ok(batch.reduce((n,f) => n + sizes[f], 0) <= BATCH_LIMITS.targetBytes);
  }
});
