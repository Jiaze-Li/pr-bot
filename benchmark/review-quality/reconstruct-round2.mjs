// Offline reconstruction of round-2 model-visible Read evidence for the Claude arms. No model call, no network.
// The original records are NEVER modified: the corrected result is written to results-round2/derived/.
//
// Why: round2.mjs at 9dac20e resolved transcript Read inputs with a bare path.resolve() (against the process cwd), so relative
// inputs ("transport/ppms/ui/panel.py", "base-version/...", which the Gateway resolves against its cwd and then safe-target)
// never matched a root and every Claude `model_visible_reads` came out empty. This re-derives them from what the records DO hold:
// per Read the input path and `visible_runs` (the contiguous numbered lines literally present in the tool result, computed at run time).
// Nothing is inferred about lines that are not recorded: an error result, a result without the Gateway footer, or a Read whose
// path matches no root is listed as `unknown`/`unattributed`, never as seen.
//   node benchmark/review-quality/reconstruct-round2.mjs [--results benchmark/review-quality/results-round2]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readKeyFor, contiguousRuns } from './round2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The real work dir is gone (CI runner). Keys are root-relative, so a synthetic lexical layout reproduces them exactly.
export const SYNTHETIC = Object.freeze({ cwd: '/work', safeRoot: '/work/safe-target', contextRoot: '/work/.review-context' });

export function reconstructRecord(record, layout = SYNTHETIC) {
  if (record.provider !== 'claude' || !Array.isArray(record.transcript)) return null;
  const reads = new Map();
  const unattributed = [];
  const unknown = [];
  for (const [index, entry] of record.transcript.entries()) {
    if (entry.tool !== 'Read') continue;
    const file_path = entry.input?.file_path;
    if (entry.is_error) continue; // a denied/failed Read put no file content in the model's context
    if (!Array.isArray(entry.visible_runs)) { unknown.push({ index, file_path, reason: 'record has no visible_runs' }); continue; }
    if (entry.footer_present === false) { unknown.push({ index, file_path, reason: 'result lacked the gateway footer; visibility not established' }); continue; }
    const key = readKeyFor(file_path, layout);
    if (!key) { unattributed.push({ index, file_path, visible_runs: entry.visible_runs }); continue; }
    const known = reads.get(key) ?? { total: null, spans: [] };
    known.spans.push(...entry.visible_runs);
    reads.set(key, known);
  }
  // total line counts came from the "[lines=N]" header, which the transcript preview does not always retain; take them from the gateway log when it has the same key
  const gateway = new Map((record.gateway_reads ?? []).map((g) => [g.key, g.total]));
  const model_visible_reads = [...reads.entries()].map(([key, v]) => ({ key, total: gateway.get(key) ?? null, spans: v.spans, merged_runs: contiguousRuns([...new Set(v.spans.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)))].sort((x, y) => x - y)) }));
  const recordedKeys = new Set(model_visible_reads.map((r) => r.key));
  const gatewayKeys = new Set(gateway.keys());
  return {
    arm: record.arm, workload: record.workload,
    model_visible_reads,
    unattributed_reads: unattributed, unknown_reads: unknown,
    cross_check: {
      gateway_log_keys: [...gatewayKeys].sort(),
      visible_keys: [...recordedKeys].sort(),
      in_gateway_not_visible: [...gatewayKeys].filter((k) => !recordedKeys.has(k)).sort(),
      visible_not_in_gateway: [...recordedKeys].filter((k) => !gatewayKeys.has(k)).sort(),
    },
  };
}

// Old-side evidence the frozen answer key cites BY LINE NUMBER in the pre-change app.py (ground-truth.json old_evidence). Assumes
// base-version/transport/ppms/app.py is numbered as that key cites it; the mounted work dir was not retained, so this is not
// re-verified against file bytes. Only Read spans count; a Grep hit that showed a line is not parsed (reported as a limit).
export const OLD_EVIDENCE = Object.freeze({
  'GT-01': { workload: 'W1', lines: [6308, 6320] },
  'GT-03': { workload: 'W4', lines: [6520, 6521, 6522, 6523, 6524, 6525] },
  'GT-06': { workload: 'W2', lines: [4930, 5271] },
});
export function oldEvidenceVisibility(records) {
  const out = [];
  for (const [gt, { workload, lines }] of Object.entries(OLD_EVIDENCE)) {
    for (const r of records.filter((x) => x.workload === workload)) {
      const base = r.model_visible_reads.find((v) => v.key === 'safe:base-version/transport/ppms/app.py');
      const seen = lines.filter((n) => base?.merged_runs.some(([a, b]) => n >= a && n <= b));
      out.push({ gt, arm: r.arm, workload, cited_lines: lines, lines_inside_a_model_visible_read: seen, lines_not_visible_by_read: lines.filter((n) => !seen.includes(n)) });
    }
  }
  return out;
}

export function reconstructAll(resultsDir) {
  const out = [];
  for (const arm of fs.readdirSync(resultsDir).filter((d) => /^arm-[A-Z]$/.test(d)).sort()) {
    for (const file of fs.readdirSync(path.join(resultsDir, arm)).filter((f) => /-W\d\.json$/.test(f)).sort()) {
      const record = JSON.parse(fs.readFileSync(path.join(resultsDir, arm, file), 'utf8'));
      const derived = reconstructRecord(record);
      if (derived) out.push(derived);
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--results');
  const resultsDir = i >= 0 ? process.argv[i + 1] : path.join(HERE, 'results-round2');
  const derived = reconstructAll(resultsDir);
  const dir = path.join(resultsDir, 'derived');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'model-visible-reads.json'), `${JSON.stringify({
    provenance: 'Derived offline from the unmodified raw records (transcript Read inputs and visible_runs). Original model_visible_reads fields were empty because of a path-resolution defect in round2.mjs at 9dac20e and are left as recorded. No model call. Lines not recorded as visible are not inferred; DeepSeek arm E is not reconstructed (its loop inlines every tool result, recorded as such).',
    layout: SYNTHETIC, old_evidence_visibility: oldEvidenceVisibility(derived), records: derived,
  }, null, 2)}\n`);
  for (const r of derived) console.log(`${r.arm} ${r.workload}: visible files=${r.model_visible_reads.length} unattributed=${r.unattributed_reads.length} unknown=${r.unknown_reads.length} gateway-only=${r.cross_check.in_gateway_not_visible.length}`);
}
