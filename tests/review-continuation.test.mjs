import test from 'node:test';
import assert from 'node:assert/strict';
import { readState, renderComment, evaluateComment, BOT_LOGIN, MAX_ATTEMPTS } from '../scripts/review-contract.mjs';
import { runReview, dispatchContinuation, RUN_LIMITS, loadContext } from '../scripts/review.mjs';
import { makeScope } from '../scripts/review-engine.mjs';
import { requirementsHash } from '../scripts/review-planning.mjs';
import { REPO, PR, MERGE_BASE, fakeGithub, makeContext, contextFiles, scriptedProvider, model, sha } from './helpers/harness.mjs';

const envFor = (gh, extra = {}) => ({ TARGET_REPO: REPO, PR_NUMBER: String(PR), HEAD_SHA: gh.head, ...extra });
const run = ({ gh, ctx, provider, extra = {}, now = () => Date.now(), planOnly = false }) => runReview({ env: envFor(gh, extra), github: gh, provider, loadCtx: ctx, now, log: () => {}, planOnly });
const stateOf = (gh) => gh.state_().state;
const all = (c) => model.ok({ assigned: c.assigned });
const files = (n) => Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(2, '0')}.js`);
const p3 = { severity: 'P3', title: 'Suggestion', path: 'src/f00.js', failure_path: 'Minor UI issue' };
const p2 = { ...p3, severity: 'P2', title: 'Blocking failure' };
const many = () => makeContext(files(81));
const pause = async (gh = fakeGithub()) => {
  const ctx = many(), provider = scriptedProvider(all);
  const first = await run({ gh, ctx, provider });
  assert.equal(first.status, 'IN_PROGRESS');
  assert.equal(first.continuationAttempt, 8);
  assert.equal(stateOf(gh).reviewed_files.length, 80);
  return { gh, ctx, provider, checkpoint: stateOf(gh) };
};
const resumeEnv = (gh) => ({ CONTINUATION_ATTEMPT: String(stateOf(gh).attempts_used) });
const queue = (gh, dispatch, extra = {}) => dispatchContinuation({ env: envFor(gh, resumeEnv(gh)), github: gh, dispatch, log: () => {}, ...extra });

test('#249: eight successful attempts, 30/35 credited, same-HEAD continuation completes the remaining five', async () => {
  const gh = fakeGithub();
  const names = files(35);
  const sizes = [...Array(6).fill(11300), ...Array(4).fill(17000), ...Array(5).fill(13600), ...Array(3).fill(22600), ...Array(2).fill(34000), ...Array(5).fill(13600), ...Array(3).fill(10000), ...Array(3).fill(13000), ...Array(4).fill(17000)];
  const store = contextFiles(names);
  let i = 0;
  store['pr.diff'] = store['pr.diff'].replace(/\+changed\n/g, () => '+' + 'x'.repeat(sizes[i++] - 100) + '\n');
  const ctx = () => loadContext({ contextRoot: 'unused', readFile: (name) => store[name] ?? '' });
  const provider = scriptedProvider(c => c.n === 7 ? model.ok({ assigned: c.assigned, reviewed: c.assigned.slice(0,3), unreviewed: c.assigned.slice(3), complete: false }) : model.ok({ assigned: c.assigned, findings: c.n === 4 ? [p3] : [] }));
  const first = await run({ gh, ctx, provider });
  const checkpoint = stateOf(gh);
  assert.deepEqual(provider.calls.map(c => c.assigned.length), [6,4,5,3,2,5,6,2]);
  assert.equal(first.continuationAttempt, 8);
  assert.equal(checkpoint.status, 'IN_PROGRESS');
  assert.equal(checkpoint.continuation_pending, true);
  assert.equal(checkpoint.reviewed_files.length, 30);
  assert.equal(checkpoint.completed_rounds, 0);
  assert.equal(checkpoint.stalled_attempts, 0);
  assert.equal(gh.statuses.at(-1).state, 'pending');
  assert.equal(evaluateComment({ repo: REPO, prNumber: PR, localHead: gh.head, currentHead: gh.head, currentMergeBase: MERGE_BASE, authorLogin: BOT_LOGIN, authorType: 'Bot', body: renderComment(checkpoint) }).decision, 'WAIT');
  let inputs;
  assert.equal((await queue(gh, async x => { inputs = x; })).action, 'queued');
  assert.equal(inputs.continuation_attempt, '8');
  assert.equal(inputs.head_sha, gh.head);
  const next = scriptedProvider(all);
  const result = await run({ gh, ctx, provider: next, extra: { CONTINUATION_ATTEMPT: inputs.continuation_attempt } });
  assert.equal(result.status, 'READY');
  assert.deepEqual(next.calls.flatMap(c => c.assigned).sort(), names.filter(f => !checkpoint.reviewed_files.includes(f)).sort());
  assert.equal(stateOf(gh).attempts_used, 8 + next.calls.length);
  assert.equal(stateOf(gh).completed_rounds, 1);
  assert.equal(stateOf(gh).findings.length, 1);
  assert.equal(stateOf(gh).continuation_pending, undefined);
  const duplicate = scriptedProvider(all);
  assert.equal((await run({ gh, ctx, provider: duplicate, extra: { CONTINUATION_ATTEMPT: '8' } })).action, 'skip');
  assert.equal(duplicate.calls.length, 0);
});

test('time slice also checkpoints progress, but never queues an empty slice', async () => {
  const gh = fakeGithub(), ctx = makeContext(files(11));
  let clock = 0;
  const provider = scriptedProvider(c => { clock += RUN_LIMITS.maxWallMs + 1; return all(c); });
  const r = await run({ gh, ctx, provider, now: () => clock });
  assert.equal(r.continuationAttempt, 1);
  assert.match(stateOf(gh).reason, /time limit/);
  const resumed = scriptedProvider(all);
  assert.equal((await run({ gh, ctx, provider: resumed, extra: { CONTINUATION_ATTEMPT: '1' } })).status, 'READY');
});

test('dispatch failure and failed setup preserve the checkpoint as STOPPED, never a pass or a refund', async () => {
  for (const abort of [false, true]) {
    const { gh, checkpoint, ctx } = await pause();
    const result = await queue(gh, async () => { throw new Error('HTTP 503'); }, { abort });
    assert.equal(result.status, 'STOPPED');
    assert.equal(stateOf(gh).stop_code, abort ? 'technical_failure' : 'dispatch_failed');
    assert.equal(stateOf(gh).continuation_pending, undefined);
    assert.equal(stateOf(gh).attempts_used, checkpoint.attempts_used);
    assert.deepEqual(stateOf(gh).reviewed_files, checkpoint.reviewed_files);
    const duplicate = scriptedProvider(all);
    assert.equal((await run({ gh, ctx, provider: duplicate, extra: { CONTINUATION_ATTEMPT: '8' } })).action, 'skip');
    assert.equal(duplicate.calls.length, 0);
    assert.equal((await run({ gh, ctx, provider: scriptedProvider(all) })).status, 'READY', 'ordinary authorized request can recover the same HEAD');
  }
});

test('closed, Draft, moved HEAD and changed merge base cannot enqueue or consume a continuation', async () => {
  for (const [mutate, code] of [
    [gh => { gh.state = 'closed'; }, 'pr_inactive'],
    [gh => { gh.draft = true; }, 'pr_inactive'],
    [gh => { gh.head = sha('b'); }, 'scope_changed'],
    [gh => { gh.mergeBase = sha('c'); }, 'scope_changed'],
  ]) {
    for (const phase of ['enqueue', 'consume']) {
      const { gh, ctx, checkpoint } = await pause();
      const oldEnv = envFor(gh, { CONTINUATION_ATTEMPT: '8' });
      mutate(gh);
      const provider = scriptedProvider(all);
      const result = phase === 'enqueue'
        ? await dispatchContinuation({ env: oldEnv, github: gh, dispatch: async () => assert.fail('must not dispatch'), log: () => {} })
        : await runReview({ env: oldEnv, github: gh, provider, loadCtx: ctx, log: () => {} });
      assert.equal(result.status, 'STOPPED');
      assert.equal(stateOf(gh).stop_code, code);
      assert.equal(stateOf(gh).attempts_used, checkpoint.attempts_used);
      assert.equal(provider.calls.length, 0);
    }
  }
});

test('an ordinary event may consume the checkpoint; a queued duplicate cannot consume a later checkpoint or terminal state', async () => {
  const { gh, ctx } = await pause();
  assert.equal((await run({ gh, ctx, provider: scriptedProvider(all) })).status, 'READY');
  const provider = scriptedProvider(all);
  assert.equal((await run({ gh, ctx, provider, extra: { CONTINUATION_ATTEMPT: '8' } })).action, 'skip');
  assert.equal(provider.calls.length, 0);
});

test('hard budget and two unproductive attempts take precedence over slice exhaustion', async () => {
  const gh = fakeGithub(), names = files(81), ctx = makeContext(names);
  const seed = { schema_version: 2, repo: REPO, pr_number: PR, head_sha: gh.head, status: 'STOPPED', reason: 'historical', completed_rounds: 0, completed_head_sha: null, attempts_used: MAX_ATTEMPTS - 8, attempt_budget: MAX_ATTEMPTS, stalled_attempts: 0, scope: { ...makeScope({ mergeBase: MERGE_BASE, files: names }), requirements_sha256: requirementsHash(await gh.getPr()) }, reviewed_files: names.slice(0,1), findings: [], updated_at: new Date(0).toISOString() };
  gh.comments.push({ id: '1', source: 'issue', login: BOT_LOGIN, type: 'Bot', body: renderComment(seed) });
  // 80 files, exactly 8 full batches needed initially; force a partial batch so lifetime cap wins.
  const p = scriptedProvider(c => c.n === 8 ? model.ok({ assigned: c.assigned, reviewed: c.assigned.slice(0,1), unreviewed: c.assigned.slice(1), complete: false }) : all(c));
  const r = await run({ gh, ctx, provider: p });
  assert.equal(r.status, 'STOPPED');
  assert.equal(r.continuationAttempt, undefined);
  assert.equal(stateOf(gh).stop_code, 'budget');
  assert.equal(stateOf(gh).attempts_used, MAX_ATTEMPTS);
  for (const type of ['execution', 'coverage']) {
    const nextGh = fakeGithub();
    const q = scriptedProvider(c => c.n <= 6 ? all(c) : type === 'execution' ? model.fail() : model.ok({ assigned: c.assigned, reviewed: [], unreviewed: c.assigned, complete: false, findings: [p3] }));
    const stopped = await run({ gh: nextGh, ctx, provider: q });
    assert.equal(stopped.status, 'STOPPED');
    assert.equal(stopped.continuationAttempt, undefined);
    assert.equal(q.calls.length, 8);
    assert.equal(stateOf(nextGh).stop_code, type === 'execution' ? 'technical_failure' : 'no_progress');
  }
});

test('first evidence-backed verification of a pending blocker counts as progress, but P3 and repeated verdicts do not', async () => {
  const gh = fakeGithub(), ctx = makeContext(files(11));
  await run({ gh, ctx, provider: scriptedProvider(c => model.ok({ assigned: c.assigned, findings: c.n === 1 ? [p2] : [] })) });
  gh.head = sha('b');
  const provider = scriptedProvider(c => model.ok({ assigned: c.assigned, reviewed: [], unreviewed: c.assigned, complete: false,
    prior: [{ id: 'F001', verification: 'FIXED', evidence: 'Current code demonstrates the fix' }], findings: [p3] }));
  const r = await run({ gh, ctx, provider });
  assert.equal(r.status, 'STOPPED');
  assert.equal(provider.calls.length, 3, 'one real verification followed by two unproductive repeats');
  assert.equal(stateOf(gh).stalled_attempts, 2);
  assert.equal(stateOf(gh).findings[0].verification, 'FIXED');
  assert.equal(stateOf(gh).completed_rounds, 1);
  assert.equal(stateOf(gh).reviewed_files.length, 0);
});


test('a productive slice with one final zero-credit attempt continues without erasing its stall', async () => {
  const gh = fakeGithub(), ctx = makeContext(files(81));
  const provider = scriptedProvider(c => c.n === 8
    ? model.ok({ assigned: c.assigned, reviewed: [], unreviewed: c.assigned, complete: false, findings: [p3] })
    : all(c));
  const first = await run({ gh, ctx, provider });
  assert.equal(first.continuationAttempt, 8);
  const checkpoint = stateOf(gh);
  assert.equal(checkpoint.status, 'IN_PROGRESS');
  assert.equal(checkpoint.stalled_attempts, 1);
  assert.equal(checkpoint.reviewed_files.length, 70);
  assert.equal(checkpoint.attempts_used, 8);
  assert.equal(evaluateComment({ repo: REPO, prNumber: PR, localHead: gh.head, currentHead: gh.head, currentMergeBase: MERGE_BASE, authorLogin: BOT_LOGIN, authorType: 'Bot', body: renderComment(checkpoint) }).decision, 'WAIT');
  let inputs;
  assert.equal((await queue(gh, async x => { inputs = x; })).action, 'queued');
  const resumed = scriptedProvider(all);
  assert.equal((await run({ gh, ctx, provider: resumed, extra: { CONTINUATION_ATTEMPT: inputs.continuation_attempt } })).status, 'READY');
  assert.equal(stateOf(gh).attempts_used, 10);
  assert.equal(stateOf(gh).completed_rounds, 1);
  assert.equal(stateOf(gh).stalled_attempts, 0);
  assert.deepEqual(resumed.calls.flatMap(c => c.assigned).sort(), files(81).filter(x => !checkpoint.reviewed_files.includes(x)).sort());
});
