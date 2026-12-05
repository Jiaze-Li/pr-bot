import test from 'node:test';
import assert from 'node:assert/strict';
import { MERGE_BASE, assignedFrom, fakeGithub, makeContext, model, review, scriptedProvider, sha } from './helpers/harness.mjs';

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
    await new Promise((resolve) => { gates.set(call.n, resolve); call.signal?.addEventListener('abort', resolve, { once: true }); }); // a cancelled call ends without being released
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
async function until(predicate) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(predicate(), 'condition did not become true');
}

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

test('configured concurrency is not capped at two or three: independent batches refill free slots', async () => {
  for (const slots of [3, 4]) {
    const gh = fakeGithub();
    const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
    const done = review({ gh, provider, ctx: makeContext(files(50)), env: { REVIEW_PARALLELISM: String(slots) } });
    await until(() => provider.started() >= slots);
    assert.equal(provider.started(), slots);
    assert.equal(provider.maxActive(), slots);
    await provider.release(2);
    await until(() => provider.started() >= slots + 1);
    assert.equal(provider.started(), slots + 1, 'a free slot refills while the first call is still in flight');
    for (let n = 1; n <= 5; n++) {
      if (n !== 2) {
        await until(() => provider.started() >= n);
        await provider.release(n);
      }
    }
    assert.equal((await done).status, 'READY');
    assert.equal(provider.maxActive(), slots);
    assert.equal(stateOf(gh).attempts_used, 5);
    const assigned = provider.calls.flatMap(c => c.assigned);
    assert.equal(assigned.length, 50);
    assert.equal(new Set(assigned).size, 50);
    assert.equal(stateOf(gh).completed_rounds, 1);
  }
});

test('invalid concurrency settings safely use one slot', async () => {
  for (const value of ['', '0', '-1', '2.5', 'NaN', 'Infinity', '9007199254740992']) {
    const gh = fakeGithub();
    const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
    const done = review({ gh, provider, ctx: makeContext(files(20)), env: { REVIEW_PARALLELISM: value } });
    await until(() => provider.started() >= 1);
    await settle();
    assert.equal(provider.started(), 1, `invalid value ${value}`);
    await provider.release(1);
    await until(() => provider.started() >= 2);
    await provider.release(2);
    assert.equal((await done).status, 'READY');
    assert.equal(provider.maxActive(), 1);
  }
});

test('a concurrency setting above the per-run attempt budget cannot bypass it', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
  const done = review({ gh, provider, ctx: makeContext(files(90)), env: { REVIEW_PARALLELISM: '100' } });
  await until(() => provider.started() >= 8);
  assert.equal(provider.started(), 8);
  for (let n = 1; n <= 8; n++) await provider.release(n);
  assert.equal((await done).status, 'IN_PROGRESS');
  assert.equal(provider.started(), 8);
  assert.equal(stateOf(gh).attempts_used, 8);
  assert.equal(stateOf(gh).continuation_pending, true);
  assert.equal(stateOf(gh).reviewed_files.length, 80);
});

test('scope changes cancel every configured in-flight slot, including the third', async () => {
  const gh = fakeGithub({ head: sha('a') });
  const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
  provider.canFallback = true;
  const done = review({ gh, provider, ctx: makeContext(files(40)), env: { REVIEW_PARALLELISM: '3' }, scopePollMs: 5 });
  await until(() => provider.started() === 3);
  gh.head = sha('b');
  await until(() => provider.calls.every(call => call.signal.aborted));
  assert.equal((await done).status, 'STOPPED');
  assert.equal(provider.started(), 3);
  assert.equal(stateOf(gh).attempts_used, 3);
  assert.deepEqual(stateOf(gh).reviewed_files, []);
});

test('rate limiting drains existing three-slot work before serial scheduling resumes', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider(call => call.n === 1
    ? { ok: false, error: 'HTTP 429 too many requests', errorKind: 'execution' }
    : model.ok({ assigned: call.assigned }));
  const done = review({ gh, provider, ctx: makeContext(files(30)), env: { REVIEW_PARALLELISM: '3' } });
  await until(() => provider.started() === 3);
  await provider.release(1);
  await settle();
  assert.equal(provider.started(), 3);
  await provider.release(2);
  await settle();
  assert.equal(provider.started(), 3, 'no new work while one existing call remains active');
  await provider.release(3);
  await until(() => provider.started() >= 4);
  await provider.release(4);
  assert.equal((await done).status, 'READY');
  assert.equal(provider.started(), 4);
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
  assert.equal(s.attempts_used, provider.calls.length, 'the failed attempt stays spent');
  const retried = provider.calls.slice(2).flatMap((c) => c.assigned).sort();
  assert.deepEqual(retried, [...provider.calls[0].assigned].sort(), 'only the failed batch is retried (possibly in smaller pieces); the successful batch is not reviewed again');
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

test('a terminal result releases the other in-flight call: it is cancelled and the run ends without waiting for it', async () => {
  const gh = fakeGithub({ head: sha('a') });
  const provider = gatedProvider((call) => model.ok({ assigned: call.assigned }));
  const run = review({ gh, provider, ctx: makeContext(files(20)), env: { ...PAR, HEAD_SHA: sha('a') } });
  await settle();
  gh.head = sha('b');
  await provider.release(1); // call 2 is never released by the test
  const r = await run;
  const s = stateOf(gh);
  assert.equal(r.status, 'STOPPED');
  assert.equal(provider.calls[0].signal.aborted, false, 'the settled call is not cancelled');
  assert.equal(provider.calls[1].signal.aborted, true, 'the other in-flight call is cancelled');
  assert.deepEqual(s.reviewed_files, [], 'a cancelled call is never credited');
  assert.equal(s.attempts_used, 2, 'its persisted claim stays spent');
  assert.equal(provider.started(), 2, 'cancelling does not trigger a retry or fallback');
});

test('scope polling aborts all obsolete in-flight attempts without waiting for completion or fallback', async () => {
  for (const change of ['head', 'draft', 'closed', 'requirements']) {
    const gh = fakeGithub({ head: sha('a') });
    const original = gh.getPr.bind(gh);
    let changedRequirements = false;
    gh.getPr = async (options) => {
      const pr = await original(options);
      if (changedRequirements) pr.body += ' New mandatory requirement.';
      return pr;
    };
    const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
    provider.canFallback = true;
    const done = review({ gh, provider, ctx: makeContext(files(20)), env: PAR, scopePollMs: 5 });
    await until(() => provider.started() === 2);
    if (change === 'head') gh.head = sha('b');
    if (change === 'draft') gh.draft = true;
    if (change === 'closed') gh.state = 'closed';
    if (change === 'requirements') changedRequirements = true;
    // Neither model is released by the test. The scope watcher must cancel them.
    await until(() => provider.calls.every(call => call.signal.aborted));
    const result = await done;
    assert.equal(result.status, 'STOPPED');
    assert.equal(provider.started(), 2, 'no retry or fallback of obsolete work');
    const state = stateOf(gh);
    assert.equal(state.head_sha, sha('a'));
    assert.equal(state.completed_rounds, 0);
    assert.equal(state.attempts_used, 2);
    assert.deepEqual(state.reviewed_files, []);
    assert.equal(state.stop_code, ['draft', 'closed'].includes(change) ? 'pr_inactive' : 'scope_changed');
    assert.ok(gh.statuses.every(status => status.sha === sha('a') && status.state !== 'success'));
    if (change === 'head') {
      const next = scriptedProvider(call => model.ok({ assigned: call.assigned }));
      assert.equal((await review({ gh, provider: next, ctx: makeContext(files(20)), env: PAR })).status, 'READY');
      assert.equal(stateOf(gh).head_sha, sha('b'));
      assert.equal(stateOf(gh).attempts_used, 2 + next.calls.length);
    }
  }
});

test('same scope survives polling and a transient GitHub read error; watcher stops when the result settles', async () => {
  const gh = fakeGithub();
  const original = gh.getPr.bind(gh);
  let polls = 0;
  gh.getPr = async (options) => {
    if (options?.signal && ++polls === 1) throw new Error('temporary read error');
    return original(options);
  };
  const provider = gatedProvider(call => model.ok({ assigned: call.assigned }));
  const done = review({ gh, provider, ctx: makeContext(files(1)), scopePollMs: 5 });
  await until(() => polls >= 2);
  assert.equal(provider.calls[0].signal.aborted, false);
  assert.equal(gh.writtenStates().length, 1, 'polls do not write checkpoints');
  await provider.release(1);
  assert.equal((await done).status, 'READY');
  const count = polls;
  await settle();
  assert.equal(polls, count, 'no orphan polling after completion');
  assert.equal(stateOf(gh).attempts_used, 1);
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

test('the 8-call run limit binds every launch: two free slots at 7 calls start only one more', async () => {
  const gh = fakeGithub({ head: sha('a') });
  const doc = 'docs/brief.md';
  const names = [...files(80), doc];
  const ctx = makeContext(names);
  const finding = { ...P2, path: doc, title: 'Conflicting task authorization', failure_path: 'The old contract prohibits the implementation requested by 5C.' };
  await review({ gh, provider: scriptedProvider((c) => model.ok({ assigned: c.assigned, findings: [finding] })), ctx: makeContext([doc, ...files(5)]) });
  assert.equal(stateOf(gh).findings.length, 1);
  gh.head = sha('b');
  // While the historical blocker is unverified every batch runs alone (7 serial calls); the 7th verifies it, leaving both slots free at 7 calls.
  const provider = scriptedProvider((c) => model.ok({ assigned: c.assigned,
    prior: [{ id: 'F001', verification: c.n < 7 ? 'UNCERTAIN' : 'FIXED', evidence: c.n < 7 ? '' : 'docs/brief.md:3 now explicitly authorizes code.' }] }));
  const r = await review({ gh, provider, ctx, env: { ...PAR, HEAD_SHA: sha('b') } });
  assert.equal(provider.calls.length, 8, 'never more than the run limit');
  assert.equal(r.status, 'IN_PROGRESS');
  assert.equal(stateOf(gh).continuation_pending, true);
});

test('two failed batches are both retried on the fallback provider; neither is overwritten or lost', async () => {
  const gh = fakeGithub();
  const calls = [];
  const gates = new Map();
  const provider = {
    calls, canFallback: true, fallbackName: 'backup', name: 'main', limits: { maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 1000 }, contextRoot: 'unused', preflight() {},
    async run({ prompt, fallback }) {
      const assigned = assignedFrom(prompt);
      const n = calls.push({ assigned, fallback });
      if (!fallback) { await new Promise((resolve) => gates.set(n, resolve)); return model.fail('primary down'); }
      return model.ok({ assigned });
    },
  };
  const run = review({ gh, provider, ctx: makeContext(files(20)), env: PAR });
  await settle();
  gates.get(1)(); gates.get(2)();
  const r = await run;
  const primary = calls.filter((c) => !c.fallback).map((c) => c.assigned.join());
  const backup = calls.filter((c) => c.fallback).map((c) => c.assigned.join());
  assert.equal(r.status, 'READY');
  assert.deepEqual([...backup].sort(), [...primary].sort(), 'each failed batch is retried exactly once on the fallback');
  assert.equal(new Set(calls.filter((c) => c.fallback).flatMap((c) => c.assigned)).size, 20);
});

test('a partly credited batch does not stop the free slot from taking the next independent batch', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => (call.n === 2
    ? model.ok({ assigned: call.assigned, reviewed: call.assigned.slice(0, 5), unreviewed: call.assigned.slice(5), complete: false })
    : model.ok({ assigned: call.assigned })));
  const run = review({ gh, provider, ctx: makeContext(files(30)), env: PAR });
  await settle();
  assert.equal(provider.started(), 2);
  await provider.release(2); // partial credit affects only those retry files, not fresh work
  await settle();
  assert.equal(provider.started(), 3, 'the free slot is refilled while call 1 is still in flight');
  assert.equal(provider.maxActive(), 2);
  for (let n = 1; n <= 8; n++) { await settle(); if (provider.calls.length >= n) await provider.release(n).catch(() => {}); }
  await run;
  assert.equal(stateOf(gh).status, 'READY');
});

test('a rate-limited response drops the rest of the run to one slot', async () => {
  const gh = fakeGithub();
  const provider = gatedProvider((call) => (call.n === 1 ? { ok: false, error: 'HTTP 429 too many requests', errorKind: 'execution' } : model.ok({ assigned: call.assigned })));
  const run = review({ gh, provider, ctx: makeContext(files(40)), env: PAR });
  await settle();
  await provider.release(1);
  await settle();
  assert.equal(provider.started(), 2, 'no new call is launched beside the one still running');
  await provider.release(2);
  await settle();
  assert.equal(provider.started(), 3);
  for (let n = 3; n <= 8; n++) { await settle(); if (provider.calls.length >= n) await provider.release(n).catch(() => {}); }
  await run;
  // after the 429 only one call was ever in flight at a time
  assert.ok(provider.calls.length >= 3);
});

test('three slots: incomplete batches shrink only their unresolved files; independent successes do not reset retry backoff', async () => {
  const gh = fakeGithub();
  const names = files(40);
  const provider = gatedProvider(call => call.n === 3
    ? model.ok({ assigned: call.assigned, reviewed: call.assigned.slice(0, 4), unreviewed: call.assigned.slice(4), complete: false })
    : model.ok({ assigned: call.assigned }));
  const done = review({ gh, provider, ctx: makeContext(names), env: { REVIEW_PARALLELISM: '3' } });
  await until(() => provider.started() === 3);
  assert.deepEqual(provider.calls[2].assigned, names.slice(20, 30));
  await provider.release(3);
  await until(() => provider.started() === 4);
  assert.deepEqual(provider.calls[3].assigned, names.slice(30), 'fresh batch keeps its full normal capacity');
  await provider.release(2);
  await until(() => provider.started() === 5);
  assert.deepEqual(provider.calls[4].assigned, names.slice(24, 29), 'only unresolved files retry at half capacity');
  await provider.release(1);
  await until(() => provider.started() === 6);
  assert.deepEqual(provider.calls[5].assigned, names.slice(29, 30));
  for (const n of [4, 5, 6]) await provider.release(n);
  assert.equal((await done).status, 'READY');
  const credited = provider.calls.flatMap(c => c.n === 3 ? c.assigned.slice(0, 4) : c.assigned);
  assert.deepEqual(credited.sort(), names, 'every file is credited once, with no omissions');
  assert.equal(provider.maxActive(), 3);
  assert.equal(stateOf(gh).completed_rounds, 1);
  assert.equal(stateOf(gh).attempts_used, 6);
});

test('unusable execution shrinks only its own files, without adding accepted-result unit failures', async () => {
  const gh = fakeGithub();
  const names = files(30);
  const provider = scriptedProvider(c => c.n === 1 ? model.fail('unusable') : model.ok({ assigned: c.assigned }));
  const result = await review({ gh, provider, ctx: makeContext(names) });
  assert.equal(result.status, 'READY');
  assert.deepEqual(provider.calls.map(c => c.assigned), [
    names.slice(0, 10), names.slice(10, 20), names.slice(20),
    names.slice(0, 5), names.slice(5, 10),
  ]);
  assert.ok(gh.writtenStates().every(s => s.unit_failures === undefined), 'execution errors are not accepted no-credit results');
  assert.equal(stateOf(gh).attempts_used, 5);
});

test('three slots out-of-order zero-credit batches do not trigger STALL_LIMIT before UNIT_LIMIT parks hard files', async () => {
  const gh = fakeGithub();
  const names = files(40);
  const hard = new Set(names.slice(0, 36));
  const provider = gatedProvider(call => call.assigned.some(f => hard.has(f))
    ? model.ok({ assigned: call.assigned, reviewed: [], unreviewed: call.assigned, complete: false })
    : model.ok({ assigned: call.assigned }));
  const done = review({ gh, provider, ctx: makeContext(names), env: { REVIEW_PARALLELISM: '3' } });
  await until(() => provider.started() === 3); // A1 (0..9), A2 (10..19), A3 (20..29)

  // A1 -> 0 coverage, launches fresh A4 (30..39)
  await provider.release(1);
  await until(() => provider.started() === 4);
  assert.deepEqual(provider.calls[3].assigned, names.slice(30));

  // A2 -> 0 coverage, launches retry A5 (0..4)
  await provider.release(2);
  await until(() => provider.started() === 5);
  assert.deepEqual(provider.calls[4].assigned, names.slice(0, 5));

  // A3 -> 0 coverage, launches retry A6 (5..9)
  await provider.release(3);
  await until(() => provider.started() === 6);
  assert.deepEqual(provider.calls[5].assigned, names.slice(5, 10));

  // A4, A5, A6 all return 0 coverage; none has reached UNIT_LIMIT yet, but scheduling progress prevents STALL_LIMIT
  await provider.release(4);
  await provider.release(5);
  await provider.release(6);
  await until(() => provider.started() === 8);
  await provider.release(7);
  await provider.release(8);

  const first = await done;
  assert.equal(first.status, 'IN_PROGRESS', 'scheduling progress keeps the run alive instead of tripping STALL_LIMIT');
  assert.equal(stateOf(gh).stalled_attempts, 0);
  assert.ok(first.continuationAttempt > 0);

  let r = first;
  while (r.continuationAttempt) {
    r = await review({ gh, provider: scriptedProvider(c => c.assigned.some(f => hard.has(f))
      ? model.ok({ assigned: c.assigned, reviewed: [], unreviewed: c.assigned, complete: false })
      : model.ok({ assigned: c.assigned })), ctx: makeContext(names), env: { REVIEW_PARALLELISM: '3' } });
  }
  assert.equal(r.status, 'STOPPED');
  assert.equal(stateOf(gh).stop_code, 'no_progress');
  assert.equal(stateOf(gh).reviewed_files.length, 4, 'normal files still complete after hard files park');
});

test('scheduling progress does not combine with a single execution failure to trip technical_failure or block fallback', async () => {
  const gh = fakeGithub();
  const names = files(20);
  const calls = [];
  const gates = new Map();
  let n = 0;
  const provider = {
    calls, canFallback: true, fallbackName: 'backup', name: 'main', limits: { maxTurns: 14, maxBudgetUsd: 0.5, timeoutMs: 1000 }, contextRoot: 'unused', preflight() {},
    async run({ prompt, fallback }) {
      const assigned = assignedFrom(prompt);
      const id = ++n;
      calls.push({ id, assigned, fallback });
      if (id <= 2) await new Promise((resolve) => gates.set(id, resolve));
      if (id === 1) return model.ok({ assigned, reviewed: [], unreviewed: assigned, complete: false }); // A1: 0 coverage, scheduling progress
      if (id === 2 && !fallback) return model.fail('primary down'); // A2: single primary execution failure
      return model.ok({ assigned });
    },
  };
  const done = review({ gh, provider, ctx: makeContext(names), env: PAR });
  await until(() => calls.length === 2);
  gates.get(1)();
  await settle();
  gates.get(2)();
  const r = await done;
  assert.equal(r.status, 'READY');
  assert.equal(calls.filter((c) => c.fallback).length, 1, 'queued fallback for A2 still executes');
  assert.equal(stateOf(gh).completed_rounds, 1);
});
