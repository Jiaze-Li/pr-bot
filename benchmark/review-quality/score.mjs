// Blinded adjudication helpers and metrics. Offline; never calls a model.
//
//   blind  --results <dir> --out <dir>        -> blinded-findings.json (no arm/model/prompt) + blind-key.json (kept apart)
//   score  --results <dir> --key <blind-key.json> --adjudication <adjudication.json> [--ground-truth <file>]  -> metrics JSON
//
// adjudication.json: { "findings": { "<blind id>": { "label": "TP-GT|TP-NOVEL|FP|UNCERTAIN", "gt": "GT-01"|null, "root": "<root-cause key>", "note": "..." } } }
// Findings are matched by root cause and evidence, never by text similarity; duplicates inside an arm collapse on `root`.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARMS = ['A', 'B', 'C', 'D'];
const armsOf = (results) => (results.length ? [...new Set(results.map((r) => r.arm))].sort() : ARMS);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function loadResults(dir) {
  return fs.readdirSync(dir).filter((f) => /^arm-[A-G]-[BW]\d+\.json$/.test(f)).sort().map((f) => read(path.join(dir, f)));
}

// Deterministic shuffle (seeded by content) so the adjudicator cannot infer arm order from sequence.
const rank = (text) => createHash('sha256').update(text).digest('hex');

export function blind(results) {
  const items = [];
  for (const row of results) {
    (row.structured?.findings ?? []).forEach((finding, index) => items.push({ arm: row.arm, batch: row.batch, index, finding }));
  }
  const keyed = items.map((item) => ({ ...item, token: rank(`${item.arm}|${item.batch}|${item.index}|${item.finding.title}|${item.finding.path}`) })).sort((a, b) => (a.token < b.token ? -1 : 1));
  const blinded = []; const key = {};
  keyed.forEach((item, i) => {
    const id = `X${String(i + 1).padStart(3, '0')}`;
    blinded.push({ id, batch: item.batch, ...item.finding });
    key[id] = { arm: item.arm, batch: item.batch, index: item.index };
  });
  return { blinded, key };
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);

export function score({ results, key, adjudication, groundTruth }) {
  const eligible = groundTruth.denominator.primary_eligible;
  const gtById = new Map(groundTruth.defects.map((d) => [d.id, d]));
  const arms = {};
  const ARMS = armsOf(results);
  for (const arm of ARMS) arms[arm] = { arm, roots: new Map(), executions: 0, failures: 0, findings_reported: 0 };
  for (const row of results) {
    const a = arms[row.arm]; a.executions += 1; if (!row.ok || !row.parse_ok) a.failures += 1;
  }
  for (const [id, who] of Object.entries(key)) {
    const verdict = adjudication.findings?.[id];
    if (!verdict) throw new Error(`finding ${id} has no adjudication`);
    const a = arms[who.arm]; a.findings_reported += 1;
    const finding = results.find((r) => r.arm === who.arm && r.batch === who.batch).structured.findings[who.index];
    const root = verdict.root || (verdict.gt ?? id);
    const prev = a.roots.get(root);
    const better = !prev || ({ 'TP-GT': 3, 'TP-NOVEL': 2, FP: 1, UNCERTAIN: 0 }[verdict.label] > { 'TP-GT': 3, 'TP-NOVEL': 2, FP: 1, UNCERTAIN: 0 }[prev.label]);
    if (better) a.roots.set(root, { label: verdict.label, gt: verdict.gt ?? null, severity: finding.severity, title: finding.title, batch: who.batch, root });
  }
  const matrix = Object.fromEntries(eligible.map((id) => [id, Object.fromEntries(ARMS.map((arm) => {
    const hit = [...arms[arm].roots.values()].find((r) => r.label === 'TP-GT' && r.gt === id);
    return [arm, hit ? { detected: true, reported_severity: hit.severity, truth_severity: gtById.get(id).severity, severity_agrees: hit.severity === gtById.get(id).severity } : { detected: false }];
  }))]));
  const summary = {};
  for (const arm of ARMS) {
    const roots = [...arms[arm].roots.values()];
    const tpGt = new Set(roots.filter((r) => r.label === 'TP-GT' && eligible.includes(r.gt)).map((r) => r.gt));
    const tpNovel = roots.filter((r) => r.label === 'TP-NOVEL');
    const fp = roots.filter((r) => r.label === 'FP');
    const uncertain = roots.filter((r) => r.label === 'UNCERTAIN');
    const adjudicated = tpGt.size + tpNovel.length + fp.length;
    const blocking = (r) => ['P0', 'P1', 'P2'].includes(r.severity);
    const bTp = roots.filter((r) => (r.label === 'TP-GT' || r.label === 'TP-NOVEL') && blocking(r)).length;
    const bFp = fp.filter(blocking).length;
    summary[arm] = {
      executions: arms[arm].executions, execution_failures: arms[arm].failures, findings_reported: arms[arm].findings_reported, distinct_root_causes: roots.length,
      recall: { matched: tpGt.size, denominator: eligible.length, pct: pct(tpGt.size, eligible.length) },
      precision: { actionable: tpGt.size + tpNovel.length, adjudicated, pct: pct(tpGt.size + tpNovel.length, adjudicated) },
      precision_p0_p2: { actionable: bTp, adjudicated: bTp + bFp, pct: pct(bTp, bTp + bFp) },
      novel_verified: tpNovel.map((r) => `${r.batch}: ${r.title}`), false_positives: fp.map((r) => `${r.batch} [${r.severity}]: ${r.title}`),
      uncertain: uncertain.map((r) => `${r.batch} [${r.severity}]: ${r.title}`),
      severity_disagreements: eligible.filter((id) => matrix[id][arm].detected && !matrix[id][arm].severity_agrees).map((id) => `${id}: reported ${matrix[id][arm].reported_severity}, truth ${matrix[id][arm].truth_severity}`),
      blocking_defects_found: ['P1', 'P2'].map((s) => `${s}: ${eligible.filter((id) => gtById.get(id).severity === s && matrix[id][arm].detected).length}/${eligible.filter((id) => gtById.get(id).severity === s).length}`),
    };
  }
  return { matrix, summary };
}

// Execution-level usage, independent of adjudication.
export function usage(results) {
  const out = {};
  for (const arm of armsOf(results)) {
    const rows = results.filter((r) => r.arm === arm);
    const sum = (f) => rows.reduce((s, r) => s + (Number(f(r)) || 0), 0);
    out[arm] = {
      executions: rows.length, ok: rows.filter((r) => r.ok && r.parse_ok).length,
      assigned_files: sum((r) => r.assigned.length), credited_files: sum((r) => r.credited_files.length),
      wall_s: Math.round(sum((r) => r.wall_ms) / 1000), turns: sum((r) => r.meta.num_turns), tool_calls: sum((r) => r.meta.tool_calls),
      input_tokens: sum((r) => r.meta.input_tokens), output_tokens: sum((r) => r.meta.output_tokens), thoughts_tokens: sum((r) => r.meta.thoughts_tokens),
      cost_usd_nominal: Math.round(1e4 * sum((r) => r.meta.cost_usd_nominal)) / 1e4,
      cost_sources: [...new Set(rows.map((r) => r.meta.cost_source ?? 'unknown'))],
      resolved_models: [...new Set(rows.map((r) => r.meta.resolved_model).filter(Boolean))], efforts: [...new Set(rows.map((r) => r.meta.effort).filter(Boolean))],
      error_kinds: rows.filter((r) => !r.ok).map((r) => `${r.batch}:${r.error_kind}`),
      per_batch: rows.map((r) => ({ batch: r.batch, ok: r.ok, credited: `${r.credited_files.length}/${r.assigned.length}`, findings: r.structured?.findings?.length ?? null, turns: r.meta.num_turns ?? null, wall_s: Math.round(r.wall_ms / 1000), error: r.error_kind })),
    };
  }
  return out;
}

const arg = (name, argv) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const results = loadResults(arg('results', argv));
  if (argv[0] === 'blind') {
    const out = arg('out', argv); fs.mkdirSync(out, { recursive: true });
    const { blinded, key } = blind(results);
    fs.writeFileSync(path.join(out, 'blinded-findings.json'), JSON.stringify(blinded, null, 2));
    fs.writeFileSync(path.join(out, 'blind-key.json'), JSON.stringify(key, null, 2));
    console.log(`${blinded.length} findings blinded`);
  } else if (argv[0] === 'score') {
    const groundTruth = read(arg('ground-truth', argv) ?? path.join(HERE, 'ground-truth.json'));
    console.log(JSON.stringify({ ...score({ results, key: read(arg('key', argv)), adjudication: read(arg('adjudication', argv)), groundTruth }), usage: usage(results) }, null, 2));
  } else if (argv[0] === 'usage') {
    console.log(JSON.stringify(usage(results), null, 2));
  } else throw new Error('usage: score.mjs blind|score|usage');
}
