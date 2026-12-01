// Segment acceptance (#142 follow-up): a segment must fit its Read budget as MEASURED through the real Gateway, not as
// estimated from its total bytes; and a provider that clips a tool result must not earn coverage for it. Deterministic:
// no model, no network. The original 212,958-byte panel diff is not in the repository, so a deterministic diff with
// realistic mixed line lengths (and a worst case of few huge lines) stands in for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MODEL_READ_BYTES, readCallsForChunk, maxReadCalls, maxSegmentBytes, nextUncoveredSegment, planFileSegments, segmentReadCalls } from '../scripts/review-engine.mjs';
import { ReadOnlyToolGateway } from '../scripts/tool-gateway.mjs';
import { createTranscriptSink, visibleReadsFromTranscript } from '../scripts/read-visibility.mjs';
import { runGemini } from '../scripts/gemini-provider.mjs';

const SEG_READS = segmentReadCalls(maxReadCalls(14));
const SEG_BYTES = maxSegmentBytes(maxReadCalls(14));

function setup(lines) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'segreads-')));
  const ctx = path.join(root, '.review-context');
  const safe = path.join(root, 'safe-target');
  for (const d of [ctx, safe]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'pr.diff'), `${lines.join('\n')}\n`);
  const gw = new ReadOnlyToolGateway({ safeRoot: safe, contextRoot: ctx, cwd: root, ignorePatterns: [], maxCalls: 1000,
    allowedContextFiles: ['pr.diff'], maxCallReadBytes: MODEL_READ_BYTES });
  return { gw, file: path.join(ctx, 'pr.diff') };
}

// Reads lines from..to through the real Gateway, following its cursors, and returns how many Reads that took.
async function readsTaken(gw, file, from, to) {
  let offset = from; let column = 1; let n = 0;
  for (;;) {
    const r = await gw.executeRead({ file_path: file, offset, limit: 2000, ...(column > 1 ? { start_column: column } : {}) });
    assert.equal(r.ok, true, r.error);
    n += 1;
    if (r.nextOffset === null || r.nextOffset > to) return n;
    offset = r.nextOffset; column = r.nextColumn ?? 1;
  }
}

const chunkOf = (lines) => ({ startLine: 1, endLine: lines.length, bytes: lines.reduce((a, l) => a + Buffer.byteLength(l) + 1, 0), text: `${lines.join('\n')}\n` });
// A deterministic pseudo-random line length generator (no Math.random).
const lcg = (seed) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

for (const [name, make] of [
  ['mixed realistic lines, ~213 KB', () => { const r = lcg(7); const out = []; let total = 0; while (total < 212_958) { const len = Math.floor(20 + r() ** 3 * 4_000); out.push(`+${'x'.repeat(len)}`); total += len + 2; } return out; }],
  ['7 lines of 20 KB (byte total fits the old estimate, Reads do not)', () => Array.from({ length: 7 }, () => `+${'x'.repeat(20_000)}`)],
  ['a few lines larger than one Read', () => [`+${'x'.repeat(70_000)}`, '+a', `+${'y'.repeat(40_000)}`, '+b']],
]) {
  test(`every planned segment is delivered within its Read budget by the real Gateway: ${name}`, async () => {
    const lines = make();
    const { gw, file } = setup(lines);
    const chunk = chunkOf(lines);
    const segs = planFileSegments(chunk, SEG_BYTES, SEG_READS);
    assert.equal(segs.reduce((a, s) => a + (s.to - s.from + 1), 0), lines.length, 'segments tile the file');
    for (const s of segs) {
      const taken = await readsTaken(gw, file, s.from, s.to);
      // a single line larger than the whole segment budget is unavoidable; everything else must fit
      if (s.from !== s.to) assert.ok(taken <= SEG_READS, `lines ${s.from}-${s.to} took ${taken} Reads, budget ${SEG_READS}`);
    }
    // the resumable planner agrees with the up-front plan
    const next = nextUncoveredSegment(chunk, [], SEG_BYTES, SEG_READS);
    assert.deepEqual([next.from, next.to], [segs[0].from, segs[0].to]);
  });
}

test('the old byte-only estimate was wrong for 7 lines of 20 KB: byte plan = one segment, real Reads exceed the budget', async () => {
  const lines = Array.from({ length: 7 }, () => `+${'x'.repeat(20_000)}`);
  const { gw, file } = setup(lines);
  const byBytesOnly = planFileSegments(chunkOf(lines), SEG_BYTES);
  assert.equal(byBytesOnly.length, 1);
  assert.ok(await readsTaken(gw, file, 1, 7) > SEG_READS);
  assert.ok(planFileSegments(chunkOf(lines), SEG_BYTES, SEG_READS).length > 1, 'the Read-aware plan splits it');
});

test('Gemini clipping a tool result to fit its context removes the Gateway footer, so that Read earns no coverage', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `+${String(i).padStart(4, '0')} ${'d'.repeat(1_000)}`);
  const { gw, file } = setup(lines);
  const sink = createTranscriptSink();
  const reply = (parts) => ({ ok: true, status: 200, text: async () => JSON.stringify({ modelVersion: 'g', candidates: [{ finishReason: 'STOP', content: { parts } }], usageMetadata: {} }), json: async () => ({ modelVersion: 'g', candidates: [{ finishReason: 'STOP', content: { parts } }], usageMetadata: {} }) });
  const replies = [reply([{ functionCall: { name: 'Read', args: { file_path: file, offset: 1, limit: 200 } } }]), reply([{ text: '{}' }])];
  // a history so large that the Read result has to be clipped
  await runGemini({ prompt: 'x'.repeat(1_460_000), schema: { type: 'object', properties: {} }, toolGateway: gw, env: { GEMINI_API_KEY: 'k' }, fetchImpl: async () => replies.shift() ?? replies[0] ?? reply([{ text: '{}' }]), transcript: sink }).catch(() => {});
  assert.equal(sink.results.length, 1, 'the tool result was recorded');
  assert.match(sink.results[0].text, /truncated to stay within the Gemini context limit/);
  const visible = visibleReadsFromTranscript(sink, { safeRoot: path.join(path.dirname(path.dirname(file)), 'safe-target'), contextRoot: path.dirname(file), cwd: path.dirname(path.dirname(file)) });
  assert.equal(visible.reads.size, 0);
  assert.equal(visible.anomalies.length, 1);
});

test('many short lines: the 2,000-line Read limit counts, and every segment still fits its Read budget through the real Gateway', async () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => `+${i % 10}`);
  const { gw, file } = setup(lines);
  const chunk = chunkOf(lines);
  const segs = planFileSegments(chunk, SEG_BYTES, SEG_READS);
  assert.ok(segs.length > 1, 'bytes alone would have put 30,000 short lines into one or two segments');
  for (const s of segs) {
    const taken = await readsTaken(gw, file, s.from, s.to);
    assert.ok(taken <= SEG_READS, `lines ${s.from}-${s.to} took ${taken} Reads, budget ${SEG_READS}`);
  }
  assert.ok(readCallsForChunk(chunk) >= Math.ceil(30_000 / 2000), 'the whole-file estimate respects the line limit too');
});
