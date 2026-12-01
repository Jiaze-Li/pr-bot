// Round 2: one bounded diagnostic follow-up on the SAME pinned historical case. Nothing here runs a model unless
// BOTH BENCHMARK_LIVE=1 and the exact approval phrase of manifest-round2.json are present; `prepare` and `plan` never do.
//
//   prepare --target <checkout of the case repo> --work <dir>   round-1 context + read-only pre-change files (no model)
//   plan    --work <dir>                                         frozen workloads, hashes, leak check (no model)
//   run     --arm E|F|G --work <dir> --out <dir>                 live; approval-gated
//
// What it adds over round 1, none of it in production code:
//  - the pre-change version of every changed file is readable under base-version/ (answer-free, unlabelled),
//  - every workload is delivered INLINE (small bounded chunks), so no result depends on an oversized Read,
//  - for Claude, a transcript tee records what each tool_result actually put in the model's context, and read
//    evidence is derived from THAT, not from the gateway's delivery log,
//  - effort is set per arm and recorded, and the full tool-call log (Read/Grep/Glob inputs) is kept.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPrompt, createProvider, inlineDiffs, loadContext, RESULT_SCHEMA } from '../../scripts/review.mjs';
import { creditedFiles, parseBatchOutput } from '../../scripts/review-engine.mjs';
import { runClaude } from '../../scripts/claude-provider.mjs';
import { runDeepSeek } from '../../scripts/deepseek-provider.mjs';
import { OPENCODE_GO_BASE_URL } from '../../scripts/deepseek-provider.mjs';
import { prepare } from './run-benchmark.mjs';
import { promptFor } from './prompt-variant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const loadRound2 = () => JSON.parse(fs.readFileSync(path.join(HERE, 'manifest-round2.json'), 'utf8'));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'buffer', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).slice(0, 300)}`);
  return r.stdout;
};

// The one generic sentence added to every round-2 prompt. It states a fact about the environment, nothing about the change.
export const BASE_NOTE = 'The pre-change version of each changed file that already existed is available read-only under base-version/ at the same path; use it, together with the diff, whenever old behavior matters.';
export const withBaseNote = (prompt) => {
  const marker = '\nA sanitized snapshot of the repository at that commit is in safe-target/.';
  const at = prompt.indexOf(marker);
  if (at < 0 || prompt.indexOf(marker, at + 1) >= 0) throw new Error('production prompt no longer contains the unique snapshot sentence; update the experiment');
  return `${prompt.slice(0, at + 1)}${BASE_NOTE} ${prompt.slice(at + 1)}`;
};

// ------------------------------------------------------------------ context: round-1 snapshot + pre-change files

const CONTROL_NAMES = new Set(['AGENTS.md', 'CLAUDE.md', '.mcp.json']);
const isControlPath = (p) => p.split('/').some((seg) => seg === '.git' || seg === '.claude') || CONTROL_NAMES.has(p.split('/').at(-1));

export function mountBaseVersion({ target, work, mergeBase, changedFiles, maxFileBytes = 2_000_000 }) {
  const root = path.join(work, 'safe-target', 'base-version');
  fs.rmSync(root, { recursive: true, force: true });
  const mounted = [];
  for (const file of changedFiles) {
    if (isControlPath(file) || file.split('/').some((s) => s === '..' || s === '')) continue;
    let blob;
    try { blob = git(target, ['show', `${mergeBase}:${file}`]); } catch { continue; } // added in the change: no pre-change version
    if (blob.length > maxFileBytes || blob.includes(0)) continue;
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, blob);
    mounted.push(file);
  }
  return mounted;
}

export function prepareRound2({ target, work, manifest = loadRound2() }) {
  const hashes = prepare({ target, work, manifest: { ...manifest, expected_hashes: undefined } });
  for (const [k, v] of Object.entries(manifest.case.frozen_hashes)) if (hashes[k] !== v) throw new Error(`${k} ${hashes[k]} differs from the frozen ${v}`);
  const ctx = path.join(work, '.review-context');
  const changed = fs.readFileSync(path.join(ctx, 'changed-files.txt'), 'utf8').split('\n').filter(Boolean);
  const mergeBase = fs.readFileSync(path.join(ctx, 'merge-base.txt'), 'utf8').trim();
  const mounted = mountBaseVersion({ target, work, mergeBase, changedFiles: changed });
  fs.writeFileSync(path.join(work, 'base-version-files.json'), JSON.stringify(mounted));
  return { ...hashes, base_version_files: mounted.length };
}

// ------------------------------------------------------------------ frozen workloads

// A bounded segment of one per-file diff block, delivered inline with that block's own header.
export function segmentChunk(chunk, from, to) {
  const lines = chunk.text.split('\n');
  const hunk = lines.findIndex((l, i) => i > 0 && l.startsWith('@@'));
  const header = lines.slice(0, hunk < 0 ? 1 : hunk);
  const body = lines.slice(from - chunk.startLine, to - chunk.startLine + 1);
  const text = `${[...header, `[segment: lines ${from - chunk.startLine + 1}-${to - chunk.startLine + 1} of this file's ${lines.length - 1}-line diff, shown unchanged; the rest of the file is in the snapshot]`, ...body].join('\n')}\n`;
  return { ...chunk, text, bytes: Buffer.byteLength(text, 'utf8') };
}

export function buildRound2Workload({ work, manifest = loadRound2() }) {
  const ctx = loadContext({ contextRoot: path.join(work, '.review-context') });
  const pr = JSON.parse(fs.readFileSync(path.join(work, '.review-context', 'pr.json'), 'utf8'));
  const workloads = manifest.workloads.map((w, index) => {
    const byPath = new Map(ctx.byPath);
    let assigned = w.files;
    if (w.segment) {
      const chunk = ctx.byPath.get(w.segment.file);
      if (!chunk) throw new Error(`${w.id}: no diff block for ${w.segment.file}`);
      byPath.set(w.segment.file, segmentChunk(chunk, w.segment.from, w.segment.to));
      assigned = [w.segment.file];
    }
    for (const file of assigned) if (!byPath.has(file)) throw new Error(`${w.id}: ${file} is not an in-scope changed file`);
    const { text, needsRead } = inlineDiffs({ assigned, byPath });
    if (needsRead.size) throw new Error(`${w.id}: round-2 workloads must be inline (${[...needsRead.keys()].join(', ')} needs a Read)`);
    const production = buildPrompt({
      repo: manifest.case.repo, prNumber: manifest.case.pr_label, head: manifest.case.head_sha, round: 1, pr, assigned,
      diffText: text, needsRead, batchNo: index + 1, maxTurns: manifest.limits.maxTurns,
      otherFiles: ctx.files.filter((f) => !assigned.includes(f)), deleted: ctx.deleted, pendingBlockers: [], knownFindings: [], revision: null,
    });
    const diffBytes = assigned.reduce((s, f) => s + byPath.get(f).bytes, 0);
    const segmentSha = w.segment ? sha256(byPath.get(w.segment.file).text) : null;
    if (w.segment_sha256 && w.segment_sha256 !== segmentSha) throw new Error(`${w.id}: segment text differs from the frozen ${w.segment_sha256}`);
    return { ...w, assigned, needsRead, production, diffBytes, segmentSha };
  });
  return { ctx, pr, workloads };
}

export const promptRound2 = (production, manifest = loadRound2()) => withBaseNote(promptFor(manifest.prompt.variant, production));

// ------------------------------------------------------------------ what the model could actually see (Claude)

// The Agent SDK may replace an oversized tool_result with a short preview plus a file path the model cannot open
// (it only has the gateway tools). The gateway's Read log still says "delivered". The tee records the tool_result
// text that reached the model; visibility is then the numbered lines that are literally in it.
export function teeQuery(realQuery, sink) {
  return function teed(args) {
    const iterator = realQuery(args);
    return (async function* run() {
      for await (const message of iterator) {
        const blocks = message?.message?.content;
        if (Array.isArray(blocks)) {
          for (const block of blocks) {
            if (block?.type === 'tool_use') sink.calls.set(block.id, { name: block.name, input: block.input ?? {} });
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

const numbered = /^(\d+): /;
// The gateway always ends a Read result with one of these footers. A Read result without one was altered on its way to the model.
const READ_FOOTER = /\n\[(?:EOF|next offset=\d+|more offset=\d+ col=\d+)\]\s*$/;
// Maximal runs of consecutive line numbers literally present in the text: a preview or a gap never counts as the range between its ends.
export function contiguousRuns(numbers) {
  const runs = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else if (!last || n > last[1]) runs.push([n, n]);
  }
  return runs;
}
// Mirrors ReadOnlyToolGateway Read path semantics (scripts/tool-gateway.mjs): an absolute path is normalised, a relative one is
// resolved against the gateway cwd first and, only if that is outside the read roots or missing, against safeRoot (Glob/Grep
// output is safeRoot-relative). realpath is used when the file exists; otherwise the lexical path (offline reconstruction).
const realOrLexical = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
const insideRoot = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);
export function readKeyFor(rawPath, { cwd, safeRoot, contextRoot }) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return null;
  const roots = [['safe', safeRoot && realOrLexical(safeRoot)], ['ctx', contextRoot && realOrLexical(contextRoot)]].filter(([, r]) => r);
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
export function visibleReadsFromTranscript(sink, { safeRoot, contextRoot, cwd }) {
  const reads = new Map();
  const transcript = [];
  const anomalies = [];
  for (const result of sink.results) {
    const call = sink.calls.get(result.id) ?? { name: 'unknown', input: {} };
    const entry = { tool: call.name.replace(/^mcp__gateway__/, ''), input: call.input, result_bytes: result.bytes, is_error: result.is_error, preview: result.text.slice(0, 160) };
    if (entry.tool === 'Read' && typeof call.input?.file_path === 'string') {
      const key = readKeyFor(call.input.file_path, { cwd, safeRoot, contextRoot });
      const lines = result.text.split('\n').map((l) => numbered.exec(l)?.[1]).filter(Boolean).map(Number);
      const runs = contiguousRuns(lines);
      const header = /\[lines=(\d+)\]/.exec(result.text);
      entry.visible_runs = runs;
      entry.visible_line_count = lines.length;
      entry.footer_present = READ_FOOTER.test(result.text);
      if (!result.is_error && !entry.footer_present) { entry.anomaly = 'read result lacks the gateway footer (offloaded, truncated or rewritten)'; anomalies.push({ tool_use_id: result.id, input: call.input, bytes: result.bytes }); }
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

// The only reasons an arm does not start its next workload. Pure so it can be tested without a model.
export function stopReason({ nominal, consecutiveInfra, anomalies, provider, manifest }) {
  if (provider === 'claude' && anomalies > 0) return 'measurement defect: a Claude tool result reached the model altered (offloaded or truncated); remaining executions of this arm are not started';
  if (nominal >= manifest.stop.arm_nominal_cost_usd) return `arm nominal cost ${nominal.toFixed(2)} reached ${manifest.stop.arm_nominal_cost_usd}`;
  if (consecutiveInfra >= manifest.stop.consecutive_infrastructure_failures) return `${consecutiveInfra} consecutive infrastructure failures`;
  return null;
}

// ------------------------------------------------------------------ arms

export function armEnvRound2(arm, manifest, source = process.env) {
  const spec = manifest.arms[arm];
  if (!spec) throw new Error(`unknown arm ${arm}`);
  const env = {
    PATH: source.PATH, HOME: source.HOME, TMPDIR: source.TMPDIR, REVIEW_PROVIDER: spec.provider, // never a fallback
    REVIEW_MAX_TURNS: String(manifest.limits.maxTurns), REVIEW_MAX_BUDGET_USD: String(manifest.limits.maxBudgetUsd), REVIEW_TIMEOUT_MS: String(manifest.limits.timeoutMs),
  };
  if (spec.provider === 'claude') { env.CLAUDE_CODE_OAUTH_TOKEN = source.CLAUDE_CODE_OAUTH_TOKEN; env.REVIEW_CLAUDE_MODEL = spec.model; }
  else {
    env.DEEPSEEK_BASE_URL = OPENCODE_GO_BASE_URL; env.DEEPSEEK_MODEL = spec.model; env.OPENCODE_GO_API_KEY = source.OPENCODE_GO_API_KEY; env.DEEPSEEK_REASONING_EFFORT = spec.effort;
    for (const key of ['DEEPSEEK_INPUT_PRICE_PER_MTOK', 'DEEPSEEK_OUTPUT_PRICE_PER_MTOK', 'DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK']) if (source[key]) env[key] = source[key];
  }
  return env;
}

// Wraps the REAL provider runner to set effort, tee the Claude transcript and keep the whole tool log. Nothing else changes.
export function instrumentedRunner(spec, { sdkQuery = null } = {}) {
  return async (args) => {
    const sink = { calls: new Map(), results: [] };
    let outcome;
    if (spec.provider === 'claude') {
      const query = sdkQuery ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
      outcome = await runClaude({ ...args, effort: spec.effort, queryImpl: teeQuery(query, sink) });
      outcome.meta = { ...outcome.meta, effort: spec.effort };
    } else {
      outcome = await runDeepSeek(args);
    }
    const history = (args.toolGateway.history ?? []).map((h) => ({ tool: h.toolName, status: h.status, input: h.input, bytes: h.bytes, truncated: h.truncated }));
    return { ...outcome, instrumentation: { sink, gateway_calls: history } };
  };
}

export async function runRound2Arm({ arm, work, out, manifest = loadRound2(), env = process.env, runModel = null, live = env.BENCHMARK_LIVE === '1', now = () => Date.now() }) {
  if (!runModel && !(live && env.BENCHMARK_ROUND2_APPROVAL === manifest.approval.phrase)) {
    throw new Error('round-2 live calls need BENCHMARK_LIVE=1 and the exact approval phrase; refusing');
  }
  const spec = manifest.arms[arm];
  const { ctx, workloads } = buildRound2Workload({ work, manifest });
  if (workloads.length * Object.keys(manifest.arms).length > manifest.ceiling.executions) throw new Error('workloads x arms exceeds the frozen ceiling');
  const absWork = path.resolve(work);
  const safeRoot = path.join(absWork, 'safe-target');
  const contextRoot = path.join(absWork, '.review-context');
  const modelEnv = { ...armEnvRound2(arm, manifest, env), SAFE_REPO_DIR: safeRoot, REVIEW_CONTEXT_DIR: contextRoot };
  const provider = await createProvider({ env: modelEnv, cwd: absWork, runModel: runModel ?? instrumentedRunner(spec) });
  provider.preflight();
  fs.mkdirSync(out, { recursive: true });
  const rows = [];
  let nominal = 0;
  let consecutiveInfra = 0;
  let anomalyCount = 0;
  for (const [index, w] of workloads.entries()) {
    const stop = stopReason({ nominal, consecutiveInfra, anomalies: anomalyCount, provider: spec.provider, manifest });
    if (stop) { rows.push({ arm, workload: w.id, skipped: true, reason: stop }); fs.writeFileSync(path.join(out, `arm-${arm}-${w.id}.json`), JSON.stringify(rows.at(-1), null, 2)); continue; }
    const prompt = promptRound2(w.production, manifest);
    const started = now();
    let outcome;
    try { outcome = await provider.run({ prompt, ignore: ctx.ignore, fallback: false, schema: RESULT_SCHEMA }); }
    catch (error) { outcome = { ok: false, errorKind: 'exception', error: String(error?.message ?? error).slice(0, 300), meta: {} }; }
    const parsed = outcome.ok ? parseBatchOutput(outcome.structured) : { ok: false, error: outcome.error ?? 'no result' };
    const sink = outcome.instrumentation?.sink ?? { calls: new Map(), results: [] };
    const visible = visibleReadsFromTranscript(sink, { safeRoot, contextRoot, cwd: absWork });
    anomalyCount += visible.anomalies.length;
    // Credit follows what the model could see: for Claude the transcript-derived reads replace the gateway log.
    const readsForCredit = spec.provider === 'claude' ? visible.reads : (outcome.reads ?? new Map());
    const credited = parsed.ok ? creditedFiles({ assigned: w.assigned, coverage: parsed.value.coverage, needsRead: w.needsRead, reads: readsForCredit }) : [];
    const infra = !outcome.ok && ['timeout', 'execution', 'exception', 'config'].includes(outcome.errorKind ?? 'exception') || /HTTP 5\d\d/.test(String(outcome.error ?? ''));
    consecutiveInfra = infra ? consecutiveInfra + 1 : 0;
    nominal += Number(outcome.meta?.cost_usd_nominal) || 0;
    const row = {
      arm, workload: w.id, execution: index + 1, kind: w.kind, provider: spec.provider, requested_model: spec.model, effort: spec.effort,
      prompt_variant: manifest.prompt.variant, prompt_sha256: sha256(prompt.replace(/(REQ|DIFF)-[0-9a-f-]{36}/g, '$1-NONCE')), prompt_bytes: Buffer.byteLength(prompt),
      assigned: w.assigned, assigned_diff_bytes: w.diffBytes, segment_sha256: w.segmentSha,
      ok: Boolean(outcome.ok), parse_ok: parsed.ok, error_kind: outcome.ok ? null : (outcome.errorKind ?? 'unknown'), error: outcome.ok ? null : String(outcome.error ?? '').slice(0, 300),
      structured: outcome.structured ?? null, credited_files: credited, meta: outcome.meta ?? {}, wall_ms: now() - started,
      gateway_reads: [...(outcome.reads ?? new Map()).entries()].map(([key, v]) => ({ key, total: v.total, spans: v.spans })),
      model_visible_reads: spec.provider === 'claude' ? [...visible.reads.entries()].map(([key, v]) => ({ key, total: v.total, spans: v.spans })) : 'same as gateway_reads (the DeepSeek loop inlines every tool result)',
      tool_calls: outcome.instrumentation?.gateway_calls ?? [],
      transcript: spec.provider === 'claude' ? visible.transcript : null,
      transcript_anomalies: visible.anomalies,
    };
    rows.push(row);
    fs.writeFileSync(path.join(out, `arm-${arm}-${w.id}.json`), JSON.stringify({ ...row, prompt }, null, 2));
    console.log(`arm ${arm} ${w.id}: ok=${row.ok} findings=${row.structured?.findings?.length ?? '-'} credited=${credited.length}/${w.assigned.length} turns=${row.meta.num_turns ?? '-'} ${Math.round(row.wall_ms / 1000)}s ${row.error ?? ''}`);
  }
  fs.writeFileSync(path.join(out, `arm-${arm}-summary.json`), JSON.stringify(rows.map(({ structured, transcript, tool_calls, gateway_reads, model_visible_reads, ...rest }) => ({ ...rest, findings: structured?.findings?.length ?? null })), null, 2));
  return rows;
}

// ------------------------------------------------------------------ CLI

const arg = (name, argv) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

async function main(argv) {
  const manifest = loadRound2();
  if (argv[0] === 'prepare') console.log(JSON.stringify(prepareRound2({ target: arg('target', argv), work: arg('work', argv), manifest })));
  else if (argv[0] === 'plan') {
    const { workloads } = buildRound2Workload({ work: arg('work', argv), manifest });
    console.log(JSON.stringify(workloads.map((w) => ({ id: w.id, kind: w.kind, files: w.assigned.length, diff_bytes: w.diffBytes, prompt_bytes: Buffer.byteLength(promptRound2(w.production, manifest)), segment_sha256: w.segmentSha })), null, 2));
  } else if (argv[0] === 'run') await runRound2Arm({ arm: arg('arm', argv), work: arg('work', argv), out: arg('out', argv), manifest });
  else throw new Error('usage: round2.mjs prepare|plan|run ...');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(String(error?.message ?? error)); process.exit(1); });
}
