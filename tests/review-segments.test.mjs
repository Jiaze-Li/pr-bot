// Bounded delivery and adaptive segmentation (#142), deterministic. No model, no network: the "model" is a script that can
// only act through the real executor and, where noted, the real Gateway. Frozen scenario: the 212,958-byte single-file panel
// diff of #140, which at main was one solo unit that never shrank (FOLLOWUP.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_LIMITS, MODEL_READ_BYTES, UNIT_LIMIT, deliveryBytes, maxReadCalls, maxSegmentBytes, nextUncoveredSegment, planFileSegments,
  readCallsFor, segmentReadCalls, shrunkSegmentBytes,
} from '../scripts/review-engine.mjs';
import { loadContext } from '../scripts/review.mjs';
import { splitDiffByFile } from '../scripts/review-shards.mjs';
import { MERGE_BASE, fakeGithub, model, review, scriptedProvider } from './helpers/harness.mjs';

const FILE = 'transport/ppms/ui/panel.py';
const TURN_READS = maxReadCalls(14);
const SEG_BYTES = maxSegmentBytes(TURN_READS);
const stateOf = (gh) => gh.state_().state;

// One file block of EXACTLY `total` bytes: header + hunk + `+` lines of 100 bytes (the last one adjusted).
function fileDiff(path, total, lineBytes = 100) {
  const head = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,9999 @@\n`;
  let body = '';
  while (Buffer.byteLength(head + body) + lineBytes <= total) body += `+${'x'.repeat(lineBytes - 2)}\n`;
  const rest = total - Buffer.byteLength(head + body);
  if (rest > 0) body += `+${'y'.repeat(rest - 2)}\n`;
  const text = head + body;
  assert.equal(Buffer.byteLength(text), total);
  return text;
}
const ctxFor = (diff, files = [FILE]) => {
  const store = { 'merge-base.txt': `${MERGE_BASE}\n`, 'ignore-patterns.txt': '', 'changed-files.txt': `${files.join('\n')}\n`, 'pr.diff': diff };
  return () => loadContext({ contextRoot: 'unused', readFile: (name) => store[name] ?? '' });
};
const segmentOf = (prompt) => { const m = /segment lines (\d+)-(\d+) of (\d+)-(\d+)/.exec(prompt); return m ? { from: Number(m[1]), to: Number(m[2]), totalFrom: Number(m[3]), totalTo: Number(m[4]) } : null; };
// A model that read exactly the lines the prompt assigned and reports its file reviewed.
const readsAssigned = (c) => {
  const seg = segmentOf(c.prompt);
  const whole = /Read \.review-context\/pr\.diff lines (\d+)-(\d+)/.exec(c.prompt);
  const span = seg ? [seg.from, seg.to] : whole ? [Number(whole[1]), Number(whole[2])] : null;
  return model.ok({ assigned: c.assigned, reads: span ? [{ key: 'ctx:pr.diff', total: span[1], spans: [span] }] : [] });
};
const noCredit = (c) => model.ok({ assigned: c.assigned, reviewed: [], unreviewed: c.assigned, complete: false });

test('the frozen 212,958-byte panel diff is delivered as bounded segments, each within its read budget, and READY needs all of them', async () => {
  const diff = fileDiff(FILE, 212_958);
  const gh = fakeGithub();
  const provider = scriptedProvider(readsAssigned);
  const r = await review({ gh, provider, ctx: ctxFor(diff) });
  assert.equal(r.status, 'READY');
  const segs = provider.calls.map((c) => segmentOf(c.prompt));
  assert.ok(segs.every(Boolean), 'every call is a segment, never the whole 213 KB');
  assert.equal(provider.calls.length, 2);
  assert.equal(segs[0].from, segs[0].totalFrom);
  assert.equal(segs[1].from, segs[0].to + 1, 'the second segment starts exactly where the first ended');
  assert.equal(segs[1].to, segs[1].totalTo);
  const block = splitDiffByFile(diff)[0];
  for (const [i, s] of segs.entries()) {
    const bytes = planFileSegments({ ...block, startLine: s.from, endLine: s.to, text: diff.split('\n').slice(s.from - 1, s.to).join('\n') + '\n' }, 1e9)[0].bytes;
    assert.ok(bytes <= SEG_BYTES, `segment ${i + 1}: ${bytes} <= ${SEG_BYTES}`);
    assert.ok(readCallsFor(bytes) <= segmentReadCalls(TURN_READS), 'a segment never needs more Reads than half the read budget');
  }
  assert.equal(stateOf(gh).attempts_used, 2);
  assert.equal(stateOf(gh).completed_rounds, 1);
});

test('the same diff without segmentation would have needed 8 Reads: the planner sees delivery bytes, not raw bytes', () => {
  const block = splitDiffByFile(fileDiff(FILE, 212_958))[0];
  assert.ok(deliveryBytes(block) > block.bytes, 'line-number prefixes are part of what the model receives');
  assert.ok(readCallsFor(deliveryBytes(block)) > segmentReadCalls(TURN_READS));
});

test('segment size boundary: exactly the segment budget is one segment, one byte more is two', () => {
  const lineBytes = 100;
  const make = (n) => ({ startLine: 1, endLine: n, bytes: n * (lineBytes - 8), text: `${Array.from({ length: n }, () => 'a'.repeat(lineBytes - 8 - 1 - 0)).join('\n')}\n` });
  const chunk = make(300);
  const total = planFileSegments(chunk, 1e12)[0].bytes;
  assert.equal(planFileSegments(chunk, total).length, 1, 'exactly the budget fits one segment');
  assert.equal(planFileSegments(chunk, total - 1).length, 2, 'one byte less than the whole forces a split');
  const segs = planFileSegments(chunk, 5_000);
  assert.deepEqual(segs.map((s) => s.to - s.from + 1).reduce((a, b) => a + b, 0), 300, 'segments tile the block exactly');
  for (let i = 1; i < segs.length; i += 1) assert.equal(segs[i].from, segs[i - 1].to + 1);
});

test('an oversized single line is its own segment: a segment holds at least one whole line and the plan terminates', () => {
  const chunk = { startLine: 10, endLine: 12, bytes: 0, text: `a\n${'z'.repeat(200_000)}\nb\n` };
  const segs = planFileSegments(chunk, 31_000);
  assert.deepEqual(segs.map((s) => [s.from, s.to]), [[10, 10], [11, 11], [12, 12]]);
  assert.deepEqual(nextUncoveredSegment(chunk, [[10, 10]], 1), { from: 11, to: 11, bytes: segs[1].bytes });
});

test('next segment starts at the first uncredited line: overlap, duplicate, gap and state written with another segment size', () => {
  const chunk = { startLine: 1, endLine: 1000, bytes: 0, text: `${Array.from({ length: 1000 }, () => 'q'.repeat(92)).join('\n')}\n` }; // 100 bytes per delivered line
  const size = 10_000; // ~ 97 lines
  // nothing credited
  assert.equal(nextUncoveredSegment(chunk, [], size).from, 1);
  // duplicate and overlapping spans merge
  assert.equal(nextUncoveredSegment(chunk, [[1, 50], [1, 50], [40, 120]], size).from, 121);
  // a gap in the middle is found, and the segment stops where credited lines begin again
  const gap = nextUncoveredSegment(chunk, [[1, 100], [131, 400]], size);
  assert.deepEqual([gap.from, gap.to], [101, 130]);
  // old state written with a much larger grid (the 1.8 MB segments at main) resumes after the credited part, never before
  assert.equal(nextUncoveredSegment(chunk, [[1, 640]], size).from, 641);
  // everything credited
  assert.equal(nextUncoveredSegment(chunk, [[1, 1000]], size), null);
  // a segment never runs into the credited lines that follow it
  assert.ok(nextUncoveredSegment(chunk, [[500, 1000]], 1e9).to === 499);
});

test('no credit shrinks the work unit by half per result, then parks the file: bounded attempts, never a false READY', async () => {
  const diff = fileDiff(FILE, 212_958);
  const gh = fakeGithub();
  const provider = scriptedProvider(noCredit);
  const r = await review({ gh, provider, ctx: ctxFor(diff) });
  assert.notEqual(r.status, 'READY');
  assert.equal(stateOf(gh).status, 'STOPPED');
  assert.equal(provider.calls.length, UNIT_LIMIT, `exactly ${UNIT_LIMIT} no-credit results, then parked`);
  const sizes = provider.calls.map((c) => { const s = segmentOf(c.prompt); return s.to - s.from + 1; });
  assert.ok(sizes[1] < sizes[0] && sizes[2] < sizes[1], `each retry works on a smaller unit: ${sizes}`);
  assert.equal(shrunkSegmentBytes(TURN_READS, 2), Math.floor(SEG_BYTES / 4));
  assert.equal(stateOf(gh).completed_rounds, 0);
});

test('partial completion is kept: credited first segment survives a bad second attempt, and the run resumes at the exact line', async () => {
  const diff = fileDiff(FILE, 212_958);
  const gh = fakeGithub();
  let n = 0;
  const provider = scriptedProvider((c) => { n += 1; return n === 2 || n === 3 ? noCredit(c) : readsAssigned(c); });
  const r = await review({ gh, provider, ctx: ctxFor(diff) });
  assert.equal(r.status, 'READY');
  const segs = provider.calls.map((c) => segmentOf(c.prompt));
  assert.equal(segs.length, 5, 'attempts 2 and 3 earn nothing; the quarter-size unit succeeds and one more segment finishes');
  assert.equal(segs[1].from, segs[0].to + 1);
  assert.ok(segs.slice(1, 4).every((s) => s.from === segs[1].from), 'a failed segment is retried from the same first uncredited line');
  assert.ok(segs[3].to < segs[1].to, '... but smaller after repeated no-credit results');
  assert.equal(segs[4].from, segs[3].to + 1);
  assert.equal(segs[4].to, segs[4].totalTo);
});

test('a rerun after a pause resumes from saved spans (no model on the credited part), and an interrupted run keeps its progress', async () => {
  const diff = fileDiff(FILE, 212_958);
  const gh = fakeGithub();
  let n = 0;
  const first = scriptedProvider((c) => { n += 1; return n === 1 ? readsAssigned(c) : model.fail(); });
  await review({ gh, provider: first, ctx: ctxFor(diff) });
  const saved = stateOf(gh).partial_spans;
  assert.ok(saved && Object.keys(saved).length === 1, 'the credited first segment is persisted');
  const second = scriptedProvider(readsAssigned);
  const r = await review({ gh, provider: second, ctx: ctxFor(diff), env: {} });
  assert.equal(r.status, 'READY');
  const resumed = segmentOf(second.calls[0].prompt);
  assert.equal(resumed.from, Object.values(saved)[0][0][1] + 1, 'the rerun asks only for the lines not yet credited');
});

test('a file that fits the segment budget in one piece is still delivered whole (small tasks do not degrade)', async () => {
  const diff = fileDiff(FILE, 90_000);
  const gh = fakeGithub();
  const provider = scriptedProvider(readsAssigned);
  const r = await review({ gh, provider, ctx: ctxFor(diff) });
  assert.equal(r.status, 'READY');
  assert.equal(provider.calls.length, 1);
  assert.equal(segmentOf(provider.calls[0].prompt), null, 'no segment framing for a block that needs at most one segment of Reads');
  assert.match(provider.calls[0].prompt, /Read \.review-context\/pr\.diff lines \d+-\d+, in segments if needed/);
});

test('constants: the Claude Read cap and the planner agree, and the assumption is explicit', () => {
  assert.equal(MODEL_READ_BYTES, 32_000);
  assert.ok(BATCH_LIMITS.readChunkBytes < MODEL_READ_BYTES, 'planner payload leaves room for the header, footer and cursor');
  assert.equal(segmentReadCalls(10), 5);
  assert.equal(segmentReadCalls(1), 1);
});

test('the prompt of a segment says that complete means THIS segment, a whole-file prompt does not', async () => {
  const seg = scriptedProvider(readsAssigned);
  await review({ gh: fakeGithub(), provider: seg, ctx: ctxFor(fileDiff(FILE, 212_958)) });
  assert.match(seg.calls[0].prompt, /ONE SEGMENT[^]*coverage\.complete and reviewedPaths refer to THIS SEGMENT ONLY/);
  const whole = scriptedProvider(readsAssigned);
  await review({ gh: fakeGithub(), provider: whole, ctx: ctxFor(fileDiff(FILE, 90_000)) });
  assert.doesNotMatch(whole.calls[0].prompt, /ONE SEGMENT/);
});

test('a single line larger than the whole segment budget cannot be credited by guessing: it shrinks, then parks, never READY', async () => {
  const head = `diff --git a/${FILE} b/${FILE}\nindex 1111111..2222222 100644\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1,3 @@\n`;
  const diff = `${head}+small\n+${'z'.repeat(400_000)}\n+small\n`;
  const gh = fakeGithub();
  const provider = scriptedProvider(noCredit);
  const r = await review({ gh, provider, ctx: ctxFor(diff) });
  assert.notEqual(r.status, 'READY');
  assert.ok(provider.calls.length <= UNIT_LIMIT, 'bounded attempts');
  assert.equal(stateOf(gh).completed_rounds, 0);
});

// Real historical case, offline: the frozen Transport-all diff of #140 rebuilt from its pinned commits (the diff itself is
// never committed). Enabled by REAL_PANEL_WORK=<dir prepared by benchmark/review-quality/run-benchmark.mjs prepare>.
const REAL_WORK = process.env.REAL_PANEL_WORK;
test('real frozen panel diff (212,958 B): planned segments fit their Read budget through the real Gateway and the review completes', { skip: !REAL_WORK && 'set REAL_PANEL_WORK to a prepared benchmark work dir' }, async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { ReadOnlyToolGateway } = await import('../scripts/tool-gateway.mjs');
  const full = fs.readFileSync(path.join(REAL_WORK, '.review-context', 'pr.diff'), 'utf8');
  const block = splitDiffByFile(full).find((b) => b.path === 'transport/ppms/ui/panel.py');
  assert.equal(block.bytes, 212_958, 'the frozen case is the one #140 observed');
  const diff = full.slice(full.indexOf(`diff --git a/${block.path}`)).split(/\ndiff --git /)[0] + '\n';
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'panel-'));
  fs.mkdirSync(path.join(tmp, 'ctx')); fs.mkdirSync(path.join(tmp, 'safe'));
  fs.writeFileSync(path.join(tmp, 'ctx', 'pr.diff'), diff);
  const gw = new ReadOnlyToolGateway({ safeRoot: path.join(tmp, 'safe'), contextRoot: path.join(tmp, 'ctx'), cwd: tmp, ignorePatterns: [], maxCalls: 1000,
    allowedContextFiles: ['pr.diff'], maxCallReadBytes: MODEL_READ_BYTES });
  const provider = scriptedProvider(readsAssigned);
  const r = await review({ gh: fakeGithub(), provider, ctx: ctxFor(diff) });
  assert.equal(r.status, 'READY');
  for (const c of provider.calls) {
    const s = segmentOf(c.prompt);
    let offset = s.from; let column = 1; let reads = 0;
    for (;;) {
      const res = await gw.executeRead({ file_path: path.join(tmp, 'ctx', 'pr.diff'), offset, limit: 2000, ...(column > 1 ? { start_column: column } : {}) });
      assert.equal(res.ok, true, res.error);
      reads += 1;
      if (res.nextOffset === null || res.nextOffset > s.to) break;
      offset = res.nextOffset; column = res.nextColumn ?? 1;
    }
    assert.ok(reads <= segmentReadCalls(TURN_READS), `segment ${s.from}-${s.to} took ${reads} Reads`);
  }
});
