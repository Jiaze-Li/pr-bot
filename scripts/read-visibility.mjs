// What the MODEL could actually see of a Read, as opposed to what the Gateway delivered.
//
// The Claude Agent SDK may replace an oversized tool_result with a short preview plus a path the model cannot open, while
// the Gateway log still says "delivered" (#140 closure, section 3). A tee records every tool_use / tool_result that passes
// through the SDK; visibility is then the numbered lines literally present in a Read result that still ends with the
// Gateway footer. Nothing here proves the model understood a line; it only establishes that the text was in its context.
// Unknown stays unknown: a result that cannot be attributed to a read root or lacks the footer grants no credit.
import fs from 'node:fs';
import path from 'node:path';

export const READ_TOOL_PREFIX = 'mcp__gateway__';
const NUMBERED = /^(\d+): /;
// The Gateway always ends a successful Read result with exactly one of these footers.
const FOOTER = /\n\[(EOF|next offset=(\d+)|more offset=(\d+) col=(\d+))\]\s*$/;

export function createTranscriptSink() { return { calls: new Map(), results: [] }; }

// Wraps an SDK `query` function. Every message passes through unchanged; only tool traffic is recorded.
export function teeQuery(realQuery, sink) {
  return function teed(args) {
    const iterator = realQuery(args);
    return (async function* run() {
      for await (const message of iterator) {
        const blocks = message?.message?.content;
        if (Array.isArray(blocks)) {
          for (const block of blocks) {
            if (block?.type === 'tool_use') sink.calls.set(block.id, { name: String(block.name ?? ''), input: block.input ?? {} });
            if (block?.type === 'tool_result') {
              const text = Array.isArray(block.content) ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : String(block.content ?? '');
              sink.results.push({ id: block.tool_use_id, bytes: Buffer.byteLength(text, 'utf8'), is_error: Boolean(block.is_error), text });
            }
          }
        }
        yield message;
      }
    }());
  };
}

// Maximal runs of consecutive line numbers literally present: a preview or a gap never counts as the range between its ends.
export function contiguousRuns(numbers) {
  const runs = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else if (!last || n > last[1]) runs.push([n, n]);
  }
  return runs;
}

// Mirrors ReadOnlyToolGateway Read path semantics: an absolute path is normalised, a relative one is resolved against the
// gateway cwd first and, only if that is outside the read roots, against safeRoot (Glob/Grep output is safeRoot-relative).
// realpath is used when the file exists, the lexical path otherwise (offline reconstruction). Keys: safe: / base: / ctx:.
const realOrLexical = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
const insideRoot = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);
export function readKeyFor(rawPath, { cwd, safeRoot, contextRoot, baseRoot = null }) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return null;
  const roots = [['safe', safeRoot && realOrLexical(safeRoot)], ['base', baseRoot && realOrLexical(baseRoot)], ['ctx', contextRoot && realOrLexical(contextRoot)]].filter(([, r]) => r);
  const locate = (file) => {
    for (const [prefix, root] of roots) if (insideRoot(root, file)) return `${prefix}:${path.relative(root, file).split(path.sep).join('/')}`;
    return null;
  };
  const first = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd ?? (safeRoot ? path.dirname(safeRoot) : process.cwd()), rawPath);
  const hit = locate(realOrLexical(first));
  if (hit) return hit;
  if (safeRoot && !path.isAbsolute(rawPath)) {
    const fallback = realOrLexical(path.resolve(safeRoot, rawPath));
    if (insideRoot(roots.find(([p]) => p === 'safe')[1], fallback)) return locate(fallback);
  }
  return null;
}

// -> { reads: Map<key, { total, spans }>, transcript, anomalies }. `reads` has the same shape as the Gateway-log reads, so
// credit code is unchanged; it is simply built from what reached the model.
export function visibleReadsFromTranscript(sink, { safeRoot, contextRoot, cwd, baseRoot = null }) {
  const reads = new Map();
  const transcript = [];
  const anomalies = [];
  const chains = new Map(); // key -> { line, col }: a single overlong line continued by column across several Reads
  for (const result of sink.results) {
    const call = sink.calls.get(result.id) ?? { name: 'unknown', input: {} };
    const tool = call.name.replace(READ_TOOL_PREFIX, '');
    const entry = { tool, input: call.input, result_bytes: result.bytes, is_error: result.is_error, preview: result.text.slice(0, 160) };
    if (tool === 'Read' && typeof call.input?.file_path === 'string') {
      const key = readKeyFor(call.input.file_path, { cwd, safeRoot, contextRoot, baseRoot });
      const footer = FOOTER.exec(result.text);
      entry.footer_present = Boolean(footer);
      if (!result.is_error && !footer) {
        entry.anomaly = 'read result lacks the gateway footer (offloaded, truncated or rewritten)';
        anomalies.push({ tool_use_id: result.id, input: call.input, bytes: result.bytes });
      }
      const numbers = result.is_error ? [] : result.text.split('\n').map((l) => NUMBERED.exec(l)?.[1]).filter(Boolean).map(Number);
      // A result without the footer reached the model altered (offloaded preview, truncated). Numbered lines literally in
      // it were seen, but its last line may have been cut, so that one is never counted.
      if (!footer && !result.is_error) numbers.pop();
      const startColumn = Number.isInteger(call.input?.start_column) && call.input.start_column > 1 ? call.input.start_column : 1;
      const cutLine = footer?.[4] !== undefined ? Number(footer[4]) : null; // [more offset=N col=C]: line N was cut inside the line
      const first = numbers[0];
      const chain = chains.get(key);
      // A continued line is whole only if the Reads started at column 1 and followed each other by column without a gap.
      const firstStartsClean = startColumn === 1 || (chain?.line === first && chain.col === startColumn);
      const whole = numbers.filter((n, i) => n !== cutLine && (i > 0 || firstStartsClean));
      if (cutLine !== null && (cutLine !== first || firstStartsClean)) chains.set(key, { line: cutLine, col: Number(footer[5]) });
      else chains.delete(key);
      const runs = contiguousRuns(whole);
      entry.visible_runs = runs;
      entry.visible_line_count = whole.length;
      const header = /\[lines=(\d+)\]/.exec(result.text);
      if (key && runs.length && !result.is_error) {
        const known = reads.get(key) ?? { total: header ? Number(header[1]) : null, spans: [] };
        known.spans.push(...runs);
        reads.set(key, known);
      }
    }
    transcript.push(entry);
  }
  return { reads, transcript, anomalies };
}

const lineCount = (spans) => { let total = 0; let end = 0; for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) { const from = Math.max(a, end + 1); if (b >= from) total += b - from + 1; end = Math.max(end, b); } return total; };

// Compares what the Gateway delivered with what the model saw, per read key. Pure; used for diagnostics only.
export function compareDeliveryToVisibility(gatewayReads, visibleReads) {
  let delivered = 0;
  let visible = 0;
  let deliveredNotVisible = 0;
  for (const [key, entry] of gatewayReads) {
    const d = lineCount(entry.spans);
    const v = visibleReads.has(key) ? lineCount(visibleReads.get(key).spans) : 0;
    delivered += d;
    visible += Math.min(d, v);
    deliveredNotVisible += Math.max(0, d - v);
  }
  return { delivered_lines: delivered, visible_lines: visible, delivered_not_visible_lines: deliveredNotVisible };
}

// Credit may rest only on lines that the Gateway delivered AND the model saw. Same shape as the Gateway reads.
export function intersectReads(gatewayReads, visibleReads) {
  const out = new Map();
  for (const [key, g] of gatewayReads) {
    const v = visibleReads.get(key);
    if (!v) continue;
    const spans = [];
    for (const [a, b] of g.spans) for (const [c, d] of v.spans) { const from = Math.max(a, c); const to = Math.min(b, d); if (from <= to) spans.push([from, to]); }
    if (spans.length) out.set(key, { total: g.total ?? v.total, spans });
  }
  return out;
}
