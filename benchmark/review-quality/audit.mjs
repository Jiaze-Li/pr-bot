// Deterministic, offline audit of the completed round-1 results. It never calls a model and never rewrites a
// historical result: it only re-reads the frozen outputs against the frozen answer key and the frozen pr.diff.
//
//   node audit.mjs --work <prepared work dir> [--out <audit.json>]
//
// It answers, per (arm, defect): was there a technical failure, was the evidence never covered, was it covered and
// missed, or detected; where the decisive old/new code sits relative to the assigned batch; and whether the gateway's
// own Read log claims delivery of material the model itself reported it could not examine.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { splitDiffByFile } from '../../scripts/review-shards.mjs';
import { spansCover } from '../../scripts/review-engine.mjs';
import { loadResults } from './score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARMS = ['A', 'B', 'C', 'D'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const normalisePrompt = (text) => String(text ?? '').replace(/(REQ|DIFF)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '$1-NONCE');
const BUDGET_CLAIM = /(budget|cap)[^.]{0,40}(ran out|exhausted|used up)|(ran out|exhausted)[^.]{0,30}budget|budget was minimal/i;

// 1-based pr.diff line of the first occurrence of `needle` inside the per-file block of `block`.
export function locate(diffLines, chunks, { block, needle }) {
  const chunk = chunks.find((c) => c.path === block);
  if (!chunk) throw new Error(`no diff block for ${block}`);
  for (let line = chunk.startLine; line <= chunk.endLine; line += 1) if (diffLines[line - 1].includes(needle)) return { block, line, blockFrom: chunk.startLine, blockTo: chunk.endLine };
  throw new Error(`needle not found in ${block}: ${needle.slice(0, 60)}`);
}

const diffBytes = (diffLines, from, to) => Buffer.byteLength(`${diffLines.slice(from - 1, to).join('\n')}\n`, 'utf8');

export function audit({ work, results = path.join(HERE, 'results'), manifest, truth, locators, adjudication }) {
  const diffText = fs.readFileSync(path.join(work, '.review-context', 'pr.diff'), 'utf8');
  const diffLines = diffText.split('\n');
  if (diffLines.at(-1) === '') diffLines.pop();
  const chunks = splitDiffByFile(diffText);
  const rows = ARMS.flatMap((arm) => loadResults(path.join(results, `arm-${arm}`)));
  const byKey = new Map(rows.map((r) => [`${r.arm}/${r.batch}`, r]));
  const batchFiles = new Map(manifest.batches.map((b) => [b.id, new Set(b.files)]));
  const matches = adjudication.ground_truth_matches ?? {};

  // ---- provenance: what exactly was run
  const provenance = {
    pr_bot_baseline_commit: manifest.pr_bot_baseline_commit,
    case: { base: manifest.case.base_sha, head: manifest.case.head_sha, pr_diff_sha256: sha256(diffText), expected_pr_diff_sha256: manifest.expected_hashes.pr_diff_sha256 },
    frozen_hashes_match: sha256(diffText) === manifest.expected_hashes.pr_diff_sha256,
    resolved_models: Object.fromEntries(ARMS.map((arm) => [arm, [...new Set(rows.filter((r) => r.arm === arm).map((r) => r.meta?.resolved_model ?? r.requested_model))]])),
    recorded_effort: Object.fromEntries(ARMS.map((arm) => [arm, [...new Set(rows.filter((r) => r.arm === arm).map((r) => r.meta?.effort ?? null))]])),
    // The prompt embeds a random per-run nonce in its untrusted-data markers; identity is judged with the nonce normalised.
    prompt_sha256_by_variant_batch: Object.fromEntries(['production', 'revised'].map((variant) => [variant, Object.fromEntries(manifest.batches.map((b) => [b.id, [...new Set(rows.filter((r) => r.variant === variant && r.batch === b.id).map((r) => sha256(normalisePrompt(r.prompt))))]]))])),
    note: 'Claude effort is not recorded by the provider (runClaude defaults to medium and does not echo it); the manifest value is from the provider source, not from the run.',
  };
  provenance.prompt_identical_across_providers_modulo_nonce = Object.values(provenance.prompt_sha256_by_variant_batch).every((byBatch) => Object.values(byBatch).every((hashes) => hashes.length === 1));

  // ---- where the decisive evidence sits
  const locality = {};
  for (const defect of truth.defects) {
    const loc = locators.locators[defect.id];
    if (!loc) throw new Error(`no locator for ${defect.id}`);
    const batches = defect.batches;
    const inBatch = (spot) => batches.some((b) => batchFiles.get(b).has(spot.block));
    const place = (spot) => {
      if (!spot) return null;
      const found = locate(diffLines, chunks, spot);
      return { ...found, in_assigned_batch: inBatch(spot), block_bytes: diffBytes(diffLines, found.blockFrom, found.blockTo) };
    };
    locality[defect.id] = {
      severity: defect.severity, batches, new_site: place(loc.new), old_site: place(loc.old),
      other_sites: (loc.other ?? []).map((o) => ({ role: o.role, ...place(o) })),
    };
    const o = locality[defect.id];
    o.old_site_distance_lines = o.old_site && o.new_site ? Math.abs(o.old_site.line - o.new_site.line) : null;
    o.old_and_new_in_same_diff_block = Boolean(o.old_site && o.new_site && o.old_site.block === o.new_site.block);
    o.old_only_reachable_through_unassigned_block = Boolean(o.old_site && !o.old_site.in_assigned_batch);
  }

  // ---- per execution: what the gateway log claims versus what the model reported
  const executions = rows.map((r) => {
    const needsBlocks = r.assigned.length === 1 ? chunks.find((c) => c.path === r.assigned[0]) : null;
    const oversized = Boolean(needsBlocks && r.assigned_diff_bytes > 70_000);
    const diffReads = (r.reads ?? []).filter((x) => x.key === 'ctx:pr.diff').flatMap((x) => x.spans);
    const gatewayCovers = oversized ? spansCover(diffReads, needsBlocks.startLine, needsBlocks.endLine) : null;
    const reported = r.structured?.coverage ?? null;
    return {
      arm: r.arm, batch: r.batch, ok: r.ok && r.parse_ok, error_kind: r.error_kind, turns: r.meta?.num_turns ?? null, cost_usd_nominal: r.meta?.cost_usd_nominal ?? null, usd_cap: manifest.limits.maxBudgetUsd,
      credited: r.credited_files.length, assigned: r.assigned.length,
      oversized_solo_diff: oversized,
      largest_single_diff_read_bytes: diffReads.length ? Math.max(...diffReads.map(([a, b]) => diffBytes(diffLines, a, b))) : null,
      gateway_log_covers_required_diff: gatewayCovers,
      model_reported_unreviewed: reported ? reported.unreviewedPaths.length : null,
      // The gateway log says "delivered"; the model says it could not examine it. Credit followed the model.
      gateway_complete_but_model_could_not_examine: gatewayCovers === true && r.credited_files.length === 0 && Boolean(reported) && reported.unreviewedPaths.length > 0,
      budget_claim_vs_actual: reported && BUDGET_CLAIM.test(`${r.structured?.summary ?? ''} ${reported.note ?? ''}`) ? { claimed_budget_exhausted: true, cost_fraction_of_cap: r.meta?.cost_usd_nominal != null ? Number((r.meta.cost_usd_nominal / manifest.limits.maxBudgetUsd).toFixed(3)) : null, turns_used: r.meta?.num_turns ?? null, max_turns: manifest.limits.maxTurns } : null,
    };
  });

  // ---- per (arm, defect) classification
  const opportunities = {};
  for (const arm of ARMS) {
    opportunities[arm] = {};
    for (const defect of truth.defects) {
      const states = defect.batches.map((b) => {
        const row = byKey.get(`${arm}/${b}`);
        if (!row || !row.ok || !row.parse_ok) return 'technical_failure';
        return row.credited_files.includes(defect.path) ? 'credited' : 'not_covered';
      });
      const detected = (matches[defect.id] ?? []).includes(arm);
      opportunities[arm][defect.id] = detected ? 'detected' : states.includes('credited') ? 'credited_missed' : states.includes('technical_failure') ? 'technical_failure' : 'not_covered';
    }
  }

  const bySeverity = (set) => truth.defects.filter((d) => set(d.severity)).map((d) => d.id);
  const groups = { all_primary: truth.denominator.primary_eligible, p0_p2: bySeverity((s) => s !== 'P3'), p3: bySeverity((s) => s === 'P3') };
  const recall = {};
  for (const arm of ARMS) {
    recall[arm] = {};
    for (const [name, ids] of Object.entries(groups)) {
      const cls = ids.map((id) => opportunities[arm][id]);
      const count = (k) => cls.filter((c) => c === k).length;
      const credited = count('detected') + count('credited_missed');
      recall[arm][name] = { defects: ids.length, detected: count('detected'), credited_opportunities: credited, credited_but_missed: count('credited_missed'), not_covered: count('not_covered'), technical_failure: count('technical_failure'),
        end_to_end_recall: `${count('detected')}/${ids.length}`, recall_on_credited_opportunities: credited ? `${count('detected')}/${credited}` : 'n/a' };
    }
  }

  return { provenance, locality, executions, opportunities, recall, groups };
}

export function toMarkdown(report) {
  const lines = [];
  lines.push('| Defect | Sev | Batch | New site (pr.diff line) | Old site (pr.diff line) | Old site in an assigned batch? | Old/new in the same diff block? |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const [id, l] of Object.entries(report.locality)) {
    lines.push(`| ${id} | ${l.severity} | ${l.batches.join('+')} | ${l.new_site ? `${l.new_site.block.split('/').pop()}:${l.new_site.line}` : '-'} | ${l.old_site ? `${l.old_site.block.split('/').pop()}:${l.old_site.line}` : '-'} | ${l.old_site ? (l.old_site.in_assigned_batch ? 'yes' : 'no') : '-'} | ${l.old_site ? (l.old_and_new_in_same_diff_block ? 'yes' : 'no') : '-'} |`);
  }
  lines.push('', '| Defect | A | B | C | D |', '| --- | --- | --- | --- | --- |');
  for (const id of Object.keys(report.locality)) lines.push(`| ${id} | ${ARMS.map((a) => report.opportunities[a][id]).join(' | ')} |`);
  lines.push('', '| Arm | All 10 | P0-P2 (8) | P3 (2) | Credited opportunities | Missed although credited | Not covered | Technical failure |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const a of ARMS) { const r = report.recall[a]; lines.push(`| ${a} | ${r.all_primary.end_to_end_recall} | ${r.p0_p2.end_to_end_recall} | ${r.p3.end_to_end_recall} | ${r.all_primary.credited_opportunities} | ${r.all_primary.credited_but_missed} | ${r.all_primary.not_covered} | ${r.all_primary.technical_failure} |`); }
  return lines.join('\n');
}

function arg(name, argv) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const report = audit({
    work: arg('work', argv), manifest: readJson(path.join(HERE, 'manifest.json')), truth: readJson(path.join(HERE, 'ground-truth.json')),
    locators: readJson(path.join(HERE, 'ground-truth-locators.json')), adjudication: readJson(path.join(HERE, 'results', 'adjudication.json')),
  });
  const out = arg('out', argv) ?? path.join(HERE, 'results', 'audit.json');
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(toMarkdown(report));
  console.log(`\nwrote ${out}`);
}
