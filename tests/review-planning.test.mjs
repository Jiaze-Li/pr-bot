import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateAttempts, requirementsHash, revisionCandidates, revisionProof, revisionReadHint } from '../scripts/review-planning.mjs';
import { attemptLimit, validateState, renderComment, BOT_LOGIN } from '../scripts/review-contract.mjs';
import { makeScope, countBatches, planBatches, BATCH_LIMITS } from '../scripts/review-engine.mjs';
import { createGithubClient, loadContext, runReview } from '../scripts/review.mjs';
import { MERGE_BASE, PR, REPO, fakeGithub, makeContext, contextFiles, model, review, scriptedProvider, sha } from './helpers/harness.mjs';

test('allocation is proportional, bounded and deterministic', () => {
  assert.deepEqual([0, 3, 8, 10, 25, 100].map(allocateAttempts), [30, 30, 32, 40, 90, 90]);
  assert.throws(() => allocateAttempts(-1), /Invalid/);
  assert.throws(() => allocateAttempts(1.5), /Invalid/);
});

test('legacy #249-like capacity stop preserves spent calls and resumes without a lifetime cap', async () => {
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
  assert.equal(gh.state_().state.attempts_used, 37);
  const second = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  const finished = await review({ gh, provider: second, ctx });
  assert.equal(finished.status, 'READY');
  const done = gh.state_().state;
  assert.equal(done.completed_rounds, 3);
  assert.equal(done.attempts_used, 39);
  assert.ok(validateState(done).ok);
  assert.ok(validateState({ ...done, attempts_used: 41 }).ok);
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
const impact = { reuse_safe: true, scope: 'cross_file', evidence: 'The retry change preserves the caller contract and all saved record invariants in src/b.js.', checked_paths: ['src/b.js'] };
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

const deltaText = (file, old = 'old-guidance', next = 'corrected-guidance') =>
  'diff --git a/' + file + ' b/' + file + '\nindex 1111111..2222222 100644\n--- a/' + file + '\n+++ b/' + file + '\n@@ -1 +1 @@\n-' + old + '\n+' + next + '\n';
const docPaths = ['README.md', 'src/a.js', 'src/b.js', 'src/c.js'];
async function prepareDocRevision({ delta = deltaText('README.md'), range = sha('a') + ' ' + sha('b'), changed = ['README.md'], findings = [] } = {}) {
  const gh = fakeGithub();
  const store = contextFiles(docPaths);
  const ctx = () => loadContext({ contextRoot: 'unused', readFile: name => store[name] ?? '' });
  const first = scriptedProvider(c => model.ok({ assigned: c.assigned, findings }));
  await review({ gh, ctx, provider: first });
  gh.head = sha('b');
  gh.getRevisionComparison = async () => compare(sha('a'), changed);
  store['revision-range.txt'] = range + '\n';
  store['revision.diff'] = delta;
  return { gh, ctx, store };
}
const localImpact = { reuse_safe: true, scope: 'local', evidence: 'The current README guidance was clarified without changing the interface, configuration semantics or execution behavior.', checked_paths: ['README.md'] };

test('one-line README revision uses exact delta and relevant current Read without reviewing other files', async () => {
  const { gh, ctx } = await prepareDocRevision();
  const provider = scriptedProvider(c => {
    assert.match(c.prompt, /complete baseline-to-current-HEAD delta: README.md/);
    assert.match(c.prompt, /-old-guidance\n\+corrected-guidance/);
    assert.doesNotMatch(c.prompt, /^diff --git a\/src\//m);
    const out = model.ok({ assigned: c.assigned, readPaths: ['README.md'] });
    out.structured.revision_impact = localImpact;
    return out;
  });
  assert.equal((await review({ gh, ctx, provider })).status, 'READY');
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0].assigned, ['README.md']);
  const done = gh.state_().state;
  assert.equal(done.completed_baseline.review_kind, 'revision');
  assert.deepEqual(done.completed_baseline.impact_checked_paths, ['README.md']);
  assert.ok(validateState(done).ok);
});

test('failed reuse never retains delta-only coverage; full review includes that path and explains rejection', async () => {
  for (const [verdict, reads, reason] of [
    [{ ...localImpact, reuse_safe: false, scope: 'uncertain' }, ['README.md'], 'reuse_not_affirmed'],
    [localImpact, [], 'impact_read_evidence_missing'],
    [{ ...localImpact, checked_paths: ['src/a.js'] }, ['src/a.js'], 'local_changed_path_not_read'],
    [{ ...localImpact, scope: 'cross_file' }, ['README.md'], 'cross_file_read_missing'],
  ]) {
    const { gh, ctx } = await prepareDocRevision();
    const logs = [];
    const provider = scriptedProvider(c => {
      const out = model.ok({ assigned: c.assigned, readPaths: reads });
      if (c.n === 1) out.structured.revision_impact = verdict;
      return out;
    });
    const result = await runReview({ env: { TARGET_REPO: REPO, PR_NUMBER: String(PR), HEAD_SHA: gh.head }, github: gh, provider, loadCtx: ctx, log: x => logs.push(x) });
    assert.equal(result.status, 'READY');
    assert.equal(provider.calls.length, 2);
    assert.deepEqual(provider.calls[0].assigned, ['README.md']);
    assert.deepEqual([...provider.calls[1].assigned].sort(), [...docPaths].sort());
    assert.equal(gh.state_().state.completed_baseline.review_kind, 'full');
    assert.ok(logs.some(l => l.includes('"revision_reuse":"' + reason + '"')));
    const newHeadWrites = gh.writtenStates().filter(x => x.head_sha === gh.head && x.status === 'IN_PROGRESS');
    assert.ok(newHeadWrites.every(x => !x.reviewed_files.includes('README.md')), 'delta-only credit must not reach the state comment');
  }
});

test('optional delta rejects stale range, extra or missing paths, mode changes, binary and oversized content', async () => {
  const variants = [
    { range: sha('c') + ' ' + sha('b') },
    { range: sha('a') + ' ' + sha('c') },
    { delta: deltaText('README.md') + deltaText('src/a.js') },
    { delta: deltaText('README.md'), changed: ['README.md', 'src/a.js'] },
    { delta: deltaText('README.md').replace('index 1111111..2222222 100644', 'old mode 100644\nnew mode 100755\nindex 1111111..2222222') },
    { delta: deltaText('README.md').replace('index 1111111..2222222 100644', 'index 1111111..2222222 120000') },
    { delta: 'diff --git a/README.md b/README.md\nBinary files a/README.md and b/README.md differ\n' },
    { delta: deltaText('README.md', 'old', 'x'.repeat(BATCH_LIMITS.targetBytes + 1)) },
    { delta: '' },
  ];
  for (const options of variants) {
    const { gh, ctx } = await prepareDocRevision(options);
    const provider = scriptedProvider(c => {
      assert.doesNotMatch(c.prompt, /complete baseline-to-current-HEAD delta:/);
      const out = model.ok({ assigned: c.assigned, readPaths: c.assigned });
      out.structured.revision_impact = { ...localImpact, checked_paths: c.assigned };
      return out;
    });
    assert.equal((await review({ gh, ctx, provider })).status, 'READY');
    assert.equal(provider.calls.length, 1);
    assert.equal(gh.state_().state.completed_baseline.review_kind, 'revision');
  }
});

test('cross-file impact needs an outside Read; historical blockers retain full-current diff', async () => {
  const { gh, ctx } = await prepareDocRevision({ findings: [oldFinding], changed: ['README.md','src/a.js'], delta: deltaText('README.md') + deltaText('src/a.js', 'old-retry', 'new-retry') });
  const provider = scriptedProvider(c => {
    assert.match(c.prompt, /complete baseline-to-current-HEAD delta: README.md\./);
    assert.doesNotMatch(c.prompt, /old-retry/);
    assert.match(c.prompt, /diff --git a\/src\/a.js b\/src\/a.js/);
    const out = model.ok({ assigned: c.assigned, prior: fixed, readPaths: ['src/b.js'] });
    out.structured.revision_impact = impact;
    return out;
  });
  assert.equal((await review({ gh, ctx, provider })).status, 'READY');
  assert.equal(provider.calls.length, 1);
  assert.deepEqual([...provider.calls[0].assigned].sort(), ['README.md','src/a.js']);
  assert.equal(gh.state_().state.findings[0].verification, 'FIXED');
  assert.equal(gh.state_().state.completed_baseline.review_kind, 'revision');
});

test('local impact requires actual Reads for every changed path and definitive historical blocker evidence', () => {
  const plan = { mode: 'revision', files: ['a','b'], changed: ['a','b'], baseline_head_sha: sha('a') };
  const state = { reviewed_files: ['a','b'], head_sha: sha('b'), findings: [] };
  const output = { coverage: { complete: true, unreviewedPaths: [] }, revision_impact: { ...localImpact, checked_paths: ['a'] } };
  const reads = new Map([['safe:a', { spans: [[1,5]] }]]);
  let reason;
  assert.equal(revisionProof({ plan, state, output, reads, onReject: r => { reason = r; } }), null);
  assert.equal(reason, 'local_changed_path_not_read');
  output.revision_impact.checked_paths.push('b');
  reads.set('safe:b', { spans: [[1,5]] });
  assert.ok(revisionProof({ plan, state, output, reads }));
  state.findings.push({ severity: 'P2', checked_head_sha: sha('a'), verification: 'OPEN' });
  assert.equal(revisionProof({ plan, state, output, reads, onReject: r => { reason = r; } }), null);
  assert.equal(reason, 'historical_blocker_unverified');
});

test('planning exposes only a trusted distinct completed baseline for optional Git delta', async () => {
  const { gh } = await prepareDocRevision();
  const env = { TARGET_REPO: REPO, PR_NUMBER: String(PR), HEAD_SHA: gh.head };
  const result = await runReview({ env, github: gh, provider: null, planOnly: true, log: () => {} });
  assert.equal(result.revisionBase, sha('a'));
  const fresh = fakeGithub();
  const noBaseline = await runReview({ env: { ...env, HEAD_SHA: fresh.head }, github: fresh, provider: null, planOnly: true, log: () => {} });
  assert.equal(noBaseline.revisionBase, null);
});

test('a substantially larger later HEAD is reviewed across slices without a lifetime cap', async () => {
  const gh = fakeGithub();
  await review({ gh, ctx: makeContext(related), provider: scriptedProvider(c => model.ok({ assigned: c.assigned, findings: [oldFinding] })) });
  gh.head = sha('b');
  const names = Array.from({ length: 35 }, (_, i) => `src/g${i}.js`);
  const provider = scriptedProvider(c => model.ok({ assigned: c.assigned }));
  const r = await review({ gh, ctx: makeContext(names, { bigDiff: names }), provider });
  assert.equal(r.status, 'IN_PROGRESS');
  assert.equal(provider.calls.length, 8);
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
  assert.equal(gh.state_().state.attempt_budget, undefined, 'retired field is no longer emitted');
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

test('revision proof canonicalizes only unambiguous observed current Read aliases', () => {
  const plan = { mode: 'revision', files: ['a'], changed: ['a'], baseline_head_sha: sha('a') };
  const state = { reviewed_files: ['a'], head_sha: sha('b'), findings: [] };
  const output = { coverage: { complete: true, unreviewedPaths: [] }, revision_impact: { ...localImpact, checked_paths: ['safe-target/a'] } };
  const reads = new Map([['safe:a', { spans: [[1,5]] }], ['base:a', { spans: [[1,5]] }]]);
  let counts;
  const proof = revisionProof({ plan, state, output, reads, readAliases: new Map([['safe-target/a', 'safe:a']]), onReadCheck: x => { counts = x; } });
  assert.deepEqual(proof.impact_checked_paths, ['a']);
  assert.equal(counts.canonicalized_paths, 1);
  assert.equal(counts.unresolved_paths, 0);
  for (const readAliases of [new Map(), new Map([['safe-target/a', 'base:a']]), new Map([['safe-target/a', null]]), new Map([['safe-target/a', 'safe:unread']])]) {
    assert.equal(revisionProof({ plan, state, output, reads, readAliases }), null);
  }
  assert.equal(revisionProof({ plan, state, output, reads: new Map([['base:a', { spans: [[1,5]] }]]), readAliases: new Map([['safe-target/a', 'safe:a']]) }), null);
  const ambiguous = new Map(reads);
  ambiguous.set('safe:safe-target/a', { spans: [[1,5]] });
  assert.equal(revisionProof({ plan, state, output, reads: ambiguous, readAliases: new Map([['safe-target/a', 'safe:a']]) }), null);
});

test('revision checkpoint names observed current paths and missing required paths, never old or diff Reads', () => {
  const plan = { changed: ['a', 'b'], files: ['a', 'b'] };
  const reads = new Map([['safe:a', { spans: [[1,5]] }], ['safe:outside', { spans: [[2,3]] }], ['safe:empty', { spans: [] }], ['base:b', { spans: [[1,5]] }], ['ctx:pr.diff', { spans: [[1,5]] }]]);
  const hint = revisionReadHint(plan, reads, true);
  const data = JSON.parse(hint.split('\n')[1]);
  assert.deepEqual(data, { current_repo_relative_reads: ['a','outside'], changed_without_current_read: ['b'], outside_assignment_reads: ['outside'] });
  assert.match(hint, /obtain missing relevant/);
  assert.match(revisionReadHint(plan, reads, false), /reuse_safe=false/);
});
