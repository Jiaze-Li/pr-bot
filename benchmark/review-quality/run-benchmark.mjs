// Isolated, manual, opt-in review-quality benchmark. It reuses the production pieces unchanged: loadContext,
// inlineDiffs, buildPrompt, planBatches, the real providers (createProvider/providerRunner), the read-only tool
// gateway, parseBatchOutput and the coverage-credit rules. It publishes nothing and changes no production state.
//
//   prepare --target <checkout of the case repo> --work <dir>   build .review-context + safe-target (no model)
//   plan    --work <dir>                                         deterministic workload report, zero model calls
//   run     --arm A|B|C|D --work <dir> --out <dir>               live; requires BENCHMARK_LIVE=1
//
// One execution per batch per arm, no retry, no fallback, at most manifest.max_executions_per_arm executions.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPrompt, createProvider, inlineDiffs, loadContext, readNeed, RESULT_SCHEMA } from '../../scripts/review.mjs';
import { BATCH_LIMITS, creditedFiles, maxReadCalls, parseBatchOutput, planBatches, readCallsFor } from '../../scripts/review-engine.mjs';
import { OPENCODE_GO_BASE_URL } from '../../scripts/deepseek-provider.mjs';
import { promptFor } from './prompt-variant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const loadManifest = () => JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.slice(0, 300)}`);
  return r.stdout;
};

// ------------------------------------------------------------------ context (mirrors .github/workflows/review.yml)

export function prepare({ target, work, manifest = loadManifest() }) {
  const { base_sha: base, head_sha: head, merge_base_sha: expectedMergeBase } = manifest.case;
  const mergeBase = git(target, ['merge-base', base, head]).trim();
  if (mergeBase !== expectedMergeBase) throw new Error(`merge-base ${mergeBase} differs from the frozen ${expectedMergeBase}`);
  const ctx = path.join(work, '.review-context');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(ctx, { recursive: true, mode: 0o700 });
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv'];
  fs.writeFileSync(path.join(ctx, 'pr.diff'), git(target, [...diffArgs, '--unified=3', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'changed-files.txt'), git(target, [...diffArgs, '--name-only', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'diff-stat.txt'), git(target, [...diffArgs, '--stat', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'merge-base.txt'), `${mergeBase}\n`);
  // Skip list comes from the BASE commit, as in production.
  let ignore = '';
  try { ignore = git(target, ['show', `${mergeBase}:.reviewbotignore`]).slice(0, 20_000); } catch { /* none */ }
  fs.writeFileSync(path.join(ctx, 'ignore-patterns.txt'), ignore);
  const requirements = fs.readFileSync(path.join(HERE, 'requirements.txt'), 'utf8');
  const [title, ...rest] = requirements.split('\n');
  fs.writeFileSync(path.join(ctx, 'pr.json'), JSON.stringify({
    number: manifest.case.pr_label, title, body: rest.join('\n').trim(), baseRefOid: base, headRefOid: head,
  }));
  const materialize = spawnSync('node', [path.join(HERE, '../../scripts/materialize-safe-tree.mjs')], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, HEAD_SHA: head, SOURCE_REPO_DIR: target, OUTPUT_DIR: path.join(work, 'safe-target'), REVIEW_CONTEXT_DIR: ctx },
  });
  if (materialize.status !== 0) throw new Error(`materialize-safe-tree failed: ${materialize.stderr.slice(0, 300)}`);
  const hashes = {
    pr_diff_sha256: sha256(fs.readFileSync(path.join(ctx, 'pr.diff'))),
    changed_files_sha256: sha256(fs.readFileSync(path.join(ctx, 'changed-files.txt'))),
    requirements_sha256: sha256(requirements),
  };
  fs.writeFileSync(path.join(work, 'context-hashes.json'), JSON.stringify(hashes, null, 2));
  return hashes;
}

// ------------------------------------------------------------------ deterministic workload

export function buildWorkload({ work, manifest = loadManifest() }) {
  const ctx = loadContext({ contextRoot: path.join(work, '.review-context') });
  const pr = JSON.parse(fs.readFileSync(path.join(work, '.review-context', 'pr.json'), 'utf8'));
  const turnReads = maxReadCalls(manifest.limits.maxTurns);
  const readsOf = (file) => (readNeed(file, ctx.byPath.get(file)) ? readCallsFor(ctx.byPath.get(file).bytes) : 0);
  const batches = manifest.batches.map((batch, index) => {
    for (const file of batch.files) if (!ctx.files.includes(file)) throw new Error(`${batch.id}: ${file} is not an in-scope changed file`);
    const plan = planBatches({ remaining: batch.files, bytesOf: (f) => ctx.byPath.get(f).bytes, readsOf, maxReads: turnReads });
    if (plan.length !== 1 || plan[0].length !== batch.files.length) throw new Error(`${batch.id} is not a single production batch (${plan.length} bins)`);
    const { text, needsRead } = inlineDiffs({ assigned: batch.files, byPath: ctx.byPath });
    const production = buildPrompt({
      repo: manifest.case.repo, prNumber: manifest.case.pr_label, head: manifest.case.head_sha, round: manifest.round, pr, assigned: batch.files,
      diffText: text, needsRead, batchNo: index + 1, maxTurns: manifest.limits.maxTurns,
      otherFiles: ctx.files.filter((f) => !batch.files.includes(f)), deleted: ctx.deleted, pendingBlockers: [], knownFindings: [], revision: null,
    });
    return { ...batch, assigned: batch.files, needsRead, production, diffBytes: batch.files.reduce((s, f) => s + ctx.byPath.get(f).bytes, 0) };
  });
  if (batches.length > manifest.max_executions_per_arm) throw new Error('manifest exceeds the per-arm execution cap');
  return { ctx, pr, batches };
}

// ------------------------------------------------------------------ one arm

export function armEnv(arm, manifest, source = process.env) {
  const spec = manifest.arms[arm];
  if (!spec) throw new Error(`unknown arm ${arm}`);
  const env = {
    PATH: source.PATH, HOME: source.HOME, TMPDIR: source.TMPDIR,
    REVIEW_PROVIDER: spec.provider, // never a fallback
    REVIEW_MAX_TURNS: String(manifest.limits.maxTurns), REVIEW_MAX_BUDGET_USD: String(manifest.limits.maxBudgetUsd), REVIEW_TIMEOUT_MS: String(manifest.limits.timeoutMs),
  };
  if (spec.provider === 'claude') {
    env.CLAUDE_CODE_OAUTH_TOKEN = source.CLAUDE_CODE_OAUTH_TOKEN;
    env.REVIEW_CLAUDE_MODEL = spec.model;
  } else {
    env.DEEPSEEK_BASE_URL = OPENCODE_GO_BASE_URL;
    env.DEEPSEEK_MODEL = spec.model;
    env.OPENCODE_GO_API_KEY = source.OPENCODE_GO_API_KEY;
    for (const key of ['DEEPSEEK_INPUT_PRICE_PER_MTOK', 'DEEPSEEK_OUTPUT_PRICE_PER_MTOK', 'DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK']) if (source[key]) env[key] = source[key];
  }
  return env;
}

export async function runArm({ arm, work, out, manifest = loadManifest(), env = process.env, runModel = null, live = env.BENCHMARK_LIVE === '1' }) {
  if (!runModel && !live) throw new Error('live model calls require BENCHMARK_LIVE=1 (explicit opt-in); refusing');
  const spec = manifest.arms[arm];
  const workload = buildWorkload({ work, manifest });
  const absWork = path.resolve(work);
  const modelEnv = { ...armEnv(arm, manifest, env), SAFE_REPO_DIR: path.join(absWork, 'safe-target'), REVIEW_CONTEXT_DIR: path.join(absWork, '.review-context') };
  const provider = await createProvider({ env: modelEnv, cwd: absWork, runModel });
  provider.preflight();
  fs.mkdirSync(out, { recursive: true });
  const rows = [];
  let executions = 0;
  for (const [index, batch] of workload.batches.entries()) {
    if (executions >= manifest.max_executions_per_arm) throw new Error('execution cap reached');
    executions += 1;
    const prompt = promptFor(spec.prompt, batch.production);
    const started = Date.now();
    let outcome;
    try { outcome = await provider.run({ prompt, ignore: workload.ctx.ignore, fallback: false, schema: RESULT_SCHEMA }); }
    catch (error) { outcome = { ok: false, errorKind: 'exception', error: String(error?.message ?? error).slice(0, 300), meta: {} }; }
    const parsed = outcome.ok ? parseBatchOutput(outcome.structured) : { ok: false, error: outcome.error ?? 'no result' };
    const credited = parsed.ok ? creditedFiles({ assigned: batch.assigned, coverage: parsed.value.coverage, needsRead: batch.needsRead, reads: outcome.reads ?? new Map() }) : [];
    const reads = [...(outcome.reads ?? new Map()).entries()].map(([key, v]) => ({ key, total: v.total, spans: v.spans }));
    const row = {
      arm, batch: batch.id, execution: index + 1, variant: spec.prompt, provider: spec.provider, requested_model: spec.model,
      prompt_sha256: sha256(prompt), prompt_bytes: Buffer.byteLength(prompt), assigned: batch.assigned, assigned_diff_bytes: batch.diffBytes,
      ok: Boolean(outcome.ok), error_kind: outcome.ok ? null : (outcome.errorKind ?? 'unknown'), error: outcome.ok ? null : String(outcome.error ?? '').slice(0, 300),
      parse_ok: parsed.ok, parse_error: parsed.ok ? null : parsed.error ?? null,
      structured: outcome.structured ?? null, credited_files: credited, reads, meta: outcome.meta ?? {}, wall_ms: Date.now() - started,
    };
    rows.push(row);
    fs.writeFileSync(path.join(out, `arm-${arm}-${batch.id}.json`), JSON.stringify({ ...row, prompt }, null, 2));
    console.log(`arm ${arm} ${batch.id}: ok=${row.ok} findings=${row.structured?.findings?.length ?? '-'} credited=${credited.length}/${batch.assigned.length} turns=${row.meta.num_turns ?? '-'} ${Math.round(row.wall_ms / 1000)}s ${row.error ?? ''}`);
  }
  fs.writeFileSync(path.join(out, `arm-${arm}-summary.json`), JSON.stringify(rows.map(({ structured, reads, ...rest }) => ({ ...rest, findings: structured?.findings?.length ?? null })), null, 2));
  return rows;
}

// ------------------------------------------------------------------ CLI

function arg(name, argv) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
  const [cmd] = argv;
  const manifest = loadManifest();
  if (cmd === 'prepare') {
    const hashes = prepare({ target: arg('target', argv), work: arg('work', argv), manifest });
    if (manifest.expected_hashes) for (const [k, v] of Object.entries(manifest.expected_hashes)) if (hashes[k] !== v) throw new Error(`${k} ${hashes[k]} differs from the frozen ${v}`);
    console.log(JSON.stringify(hashes));
  } else if (cmd === 'plan') {
    const { batches } = buildWorkload({ work: arg('work', argv), manifest });
    console.log(JSON.stringify(batches.map((b) => ({ id: b.id, files: b.assigned.length, diff_bytes: b.diffBytes, oversized_reads: [...b.needsRead.keys()].length, prompt_bytes: Buffer.byteLength(b.production) })), null, 2));
  } else if (cmd === 'run') {
    if (process.env.BENCHMARK_LIVE !== '1') throw new Error('live model calls require BENCHMARK_LIVE=1 (explicit opt-in); refusing');
    await runArm({ arm: arg('arm', argv), work: arg('work', argv), out: arg('out', argv), manifest });
  } else {
    throw new Error('usage: run-benchmark.mjs prepare|plan|run ...');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(String(error?.message ?? error)); process.exit(1); });
}

export { BATCH_LIMITS };
