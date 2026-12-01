import test from 'node:test';
import assert from 'node:assert/strict';
import { MERGE_BASE, PR, REPO, fakeGithub, makeContext, model, review, scriptedProvider, sha } from './helpers/harness.mjs';

const files = (n) => Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(2, '0')}.js`);
const stateOf = (gh) => gh.state_().state;
const P2 = { severity: 'P2', title: 'Retry drops chunk', path: 'src/f00.js', failure_path: 'Second attempt skips the final chunk so the file is truncated.' };
const PAR = { REVIEW_PARALLELISM: '2' };

// A provider whose calls finish only when the test releases them, so completion order is explicit.
function gatedProvider(outcomeOf) {
  const gates = new Map();
  let active = 0;
  let maxActive = 0;
  const provider = scriptedProvider(async (call) => {
    active += 1; maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => gates.set(call.n, resolve));
    active -= 1;
    return outcomeOf(call);
  });
  provider.release = async (n) => { for (let i = 0; i < 200 && !gates.has(n); i++) await new Promise((r) => setImmediate(r)); assert.ok(gates.has(n), `call ${n} never started`); gates.get(n)(); };
  provider.started = () => provider.calls.length;
  provider.maxActive = () => maxActive;
  return provider;
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const sameBatches = (a, b) => JSON.stringify(a) === JSON.stringify(b);

test('default is serial: one model call at a time, as before', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const run = review({ gh, provider, ctx: makeContext(files(26)) });
  await provider.release(1); await settle(); await provider.release(2); await settle(); await provider.release(3);
  const r = await run;
  assert.equal(r.status, 'READY');
  assert.equal(provider.maxActive(), 1);
});

test('two slots: never more than two calls, a finished slot is refilled at once, every file is credited once, one round is counted', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const run = review({ gh, provider, ctx: makeContext(files(26)), env: PAR });
  await settle();
  assert.equal(provider.started(), 2, 'two independent batches start together');
  await provider.release(2); // the SECOND call finishes first; the slow first call keeps running
  await settle();
  assert.equal(provider.started(), 3, 'the free slot takes the next batch while call 1 is still running');
  await provider.release(3); await provider.release(1);
  const r = await run;
  const s = stateOf(gh);
  assert.equal(r.status, 'READY');
  assert.equal(provider.maxActive(), 2);
  assert.equal(s.completed_rounds, 1);
  assert.equal(s.attempts_used, 3);
  assert.equal(new Set(provider.calls.flatMap((c) => c.assigned)).size, 26, 'no file is claimed twice');
  assert.equal(provider.calls.flatMap((c) => c.assigned).length, 26);
  assert.equal(gh.writtenStates().filter((w) => w.completed_rounds === 1).length, 1);
});

test('completion order does not change the merged state', async () => {
  const run = async (order) => {
    const gh = fakeGithub();
    const provider = gatedProvider((call) => model.ok({ assigned: call.assigned, findings: call.n === 1 ? [P2] : [] }));
    const done = review({ gh, provider, ctx: makeContext(files(20)), env: PAR });
    await settle();
    for (const n of order) await provider.release(n);
    await done;
    const { updated_at, claimed_at, ...rest } = stateOf(gh); // eslint-disable-line no-unused-vars
    return rest;
  };
  assert.deepEqual(await run([1, 2]), await run([2, 1]));
});

test('both slots reporting the same issue yields one finding, escalated never duplicated', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned, findings: [P2] }));
  const run = review({ gh, provider, ctx: makeContext(files(20)), env: PAR });
  await settle(); await provider.release(2); await provider.release(1);
  await run;
  assert.equal(stateOf(gh).findings.filter((f) => f.path === 'src/f00.js').length, 1);
});

test('one slot failing does not lose the other slot\'s credited result', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => (call.n === 1 ? model.fail('boom') : model.ok({ assigned: call.assigned })));
  const run = review({ gh, provider, ctx: makeContext(files(20)), env: PAR });
  await settle(); await provider.release(1); await provider.release(2);
  await settle();
  // the failed batch is retried (serially) until the run settles
  for (let n = 3; n <= 8; n++) { if (provider.calls.length >= n) await provider.release(n); }
  const r = await run;
  const s = stateOf(gh);
  assert.equal(r.status, 'READY');
  assert.equal(s.attempts_used, 3, 'the failed attempt stays spent; only the failed batch is retried');
  const retried = provider.calls.slice(2).flatMap((c) => c.assigned);
  assert.deepEqual(retried, provider.calls[0].assigned, 'the successful batch is not reviewed again');
});

test('HEAD moving while two calls run: nothing is credited, both attempts stay spent, the new HEAD is not passed', async () => {
  const gh = fakeGithub({ head: sha('a') });
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const run = review({ gh, provider, ctx: makeContext(files(20)), env: { ...PAR, HEAD_SHA: sha('a') } });
  await settle();
  gh.head = sha('b');
  await provider.release(1); await provider.release(2);
  const r = await run;
  const s = stateOf(gh);
  assert.equal(r.status, 'STOPPED');
  assert.deepEqual(s.reviewed_files, []);
  assert.equal(s.attempts_used, 2);
  assert.notEqual(r.status, 'READY');
});

test('an ordinary stop (time limit) ends launching only: the call still in flight is settled and credited', async () => {
  const gh = fakeGithub();
  let skew = 0;
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const run = review({ gh, provider, ctx: makeContext(files(30)), env: PAR, now: () => Date.now() + skew });
  await settle();
  skew = 31 * 60_000; // past the 30-minute run limit while both calls are running
  await provider.release(1); await settle();
  assert.equal(provider.started(), 2, 'no new call is launched after the limit');
  await provider.release(2);
  const r = await run;
  const s = stateOf(gh);
  assert.equal(r.status, 'IN_PROGRESS');
  assert.equal(s.continuation_pending, true);
  assert.equal(s.reviewed_files.length, 20, 'both in-flight results were credited before pausing');
});

test('a blocker that still needs verification keeps the run serial', async () => {
  const gh = fakeGithub();
  const first = gatedProvider((call) => model.ok({ assigned: call.assigned, findings: call.n === 1 ? [P2] : [] }));
  const ctx = makeContext(files(30));
  // Round 1 leaves a P2 behind, then a new HEAD makes it pending verification.
  const r1 = review({ gh, provider: first, ctx, env: PAR });
  await settle();
  for (const n of [1, 2]) await first.release(n);
  await settle(); await first.release(3);
  await r1;
  gh.head = sha('b');
  const second = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const r2 = review({ gh, provider: second, ctx: makeContext(files(30), { mergeBase: MERGE_BASE }), env: { ...PAR, HEAD_SHA: sha('b') } });
  await settle();
  assert.equal(second.started(), 1, 'historical blocker verification is never run beside another batch');
  for (let n = 1; n <= 6; n++) { await settle(); if (second.calls.length >= n) await second.release(n).catch(() => {}); }
  await r2;
  assert.equal(second.maxActive(), 1);
});
