// Isolated pilot executor & offline preflight for PR #143 (Option 2 vs #142 baseline).
// Reuses production loadContext, inlineDiffs, buildPrompt, createProvider, Gateway, base-target/,
// parseBatchOutput, and creditedFiles without modifying any production file under scripts/.
//
// Live execution is hard-gated on BOTH BENCHMARK_LIVE=1 AND the exact approval phrase in pilot-manifest.json.
// Never falls back, never retries, and never writes to any target PR.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPrompt, createProvider, inlineDiffs, loadContext, RESULT_SCHEMA } from '../../scripts/review.mjs';
import { creditedFiles, parseBatchOutput } from '../../scripts/review-engine.mjs';
import { applyOption2Focus, buildVerificationQuestions } from './option2-focus.mjs';
import { segmentChunk } from './round2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MATERIALIZE_SCRIPT = path.resolve(HERE, '../../scripts/materialize-safe-tree.mjs');

export const loadPilotManifest = () => JSON.parse(fs.readFileSync(path.join(HERE, 'pilot-manifest.json'), 'utf8'));
export const loadPilotGroundTruth = () => JSON.parse(fs.readFileSync(path.join(HERE, 'pilot-ground-truth.json'), 'utf8'));

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).slice(0, 300)}`);
  return r.stdout;
}

export function stripPromptNonces(prompt) {
  return String(prompt)
    .replace(/REQ-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'REQ-<NONCE>')
    .replace(/DIFF-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'DIFF-<NONCE>');
}

export function diffLinesSummary(textA, textB) {
  const a = stripPromptNonces(textA).split('\n');
  const b = stripPromptNonces(textB).split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    identicalAfterNonceStrip: prefix === a.length && prefix === b.length,
    removedFromA: a.slice(prefix, a.length - suffix),
    addedInB: b.slice(prefix, b.length - suffix),
  };
}

/**
 * Prepares an offline, pinned-commit review workspace (.review-context/, safe-target/, base-target/)
 * for one case in pilot-manifest.json using production materialize-safe-tree.mjs.
 */
export function prepareCase({ caseId, caseSpec, targetRepoDir, workDir, prMeta = null }) {
  const caseDir = path.join(workDir, caseId);
  const ctx = path.join(caseDir, '.review-context');
  const safeDir = path.join(caseDir, 'safe-target');
  const baseDir = path.join(caseDir, 'base-target');
  const mergeBase = git(targetRepoDir, ['merge-base', caseSpec.base_sha, caseSpec.head_sha]).trim();
  const expectedMergeBase = caseSpec.merge_base_sha ?? caseSpec.base_sha;
  if (mergeBase !== expectedMergeBase) {
    throw new Error(`${caseId}: merge-base ${mergeBase} differs from expected ${expectedMergeBase}`);
  }

  fs.rmSync(caseDir, { recursive: true, force: true });
  fs.mkdirSync(ctx, { recursive: true, mode: 0o700 });

  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv'];
  const prDiff = git(targetRepoDir, [...diffArgs, '--unified=3', mergeBase, caseSpec.head_sha]);
  const changedFiles = git(targetRepoDir, [...diffArgs, '--name-only', mergeBase, caseSpec.head_sha]);
  const diffStat = git(targetRepoDir, [...diffArgs, '--stat', mergeBase, caseSpec.head_sha]);

  fs.writeFileSync(path.join(ctx, 'pr.diff'), prDiff);
  fs.writeFileSync(path.join(ctx, 'changed-files.txt'), changedFiles);
  fs.writeFileSync(path.join(ctx, 'diff-stat.txt'), diffStat);
  fs.writeFileSync(path.join(ctx, 'merge-base.txt'), `${mergeBase}\n`);

  let ignore = '';
  try { ignore = git(targetRepoDir, ['show', `${mergeBase}:.reviewbotignore`]).slice(0, 20_000); } catch { /* none */ }
  fs.writeFileSync(path.join(ctx, 'ignore-patterns.txt'), ignore);

  const meta = prMeta ?? (() => {
    if (caseId === 'transport_all') {
      const req = fs.readFileSync(path.join(HERE, 'requirements.txt'), 'utf8');
      const [title, ...rest] = req.split('\n');
      return { number: 1, title, body: rest.join('\n').trim() };
    }
    const commitMsg = git(targetRepoDir, ['show', '-s', '--format=%s%n%b', caseSpec.head_sha]).trim();
    const [title, ...rest] = commitMsg.split('\n');
    return { number: caseId === 'pr_bot_119' ? 119 : 137, title, body: rest.join('\n').trim() };
  })();

  fs.writeFileSync(path.join(ctx, 'pr.json'), JSON.stringify({
    number: meta.number,
    title: meta.title,
    body: meta.body,
    baseRefOid: caseSpec.base_sha,
    headRefOid: caseSpec.head_sha,
  }, null, 2));

  const matEnv = { PATH: process.env.PATH, HOME: process.env.HOME, SOURCE_REPO_DIR: targetRepoDir, REVIEW_CONTEXT_DIR: ctx };
  const safeRes = spawnSync('node', [MATERIALIZE_SCRIPT], {
    encoding: 'utf8',
    env: { ...matEnv, HEAD_SHA: caseSpec.head_sha, OUTPUT_DIR: safeDir },
  });
  if (safeRes.status !== 0) throw new Error(`${caseId}: materialize safe-target failed: ${safeRes.stderr.slice(0, 300)}`);

  const onlyPathsFile = path.join(caseDir, 'changed-paths.nul');
  const nulPaths = changedFiles.split('\n').filter(Boolean).join('\0') + '\0';
  fs.writeFileSync(onlyPathsFile, nulPaths);
  const baseRes = spawnSync('node', [MATERIALIZE_SCRIPT], {
    encoding: 'utf8',
    env: { ...matEnv, HEAD_SHA: mergeBase, OUTPUT_DIR: baseDir, ONLY_PATHS_FILE: onlyPathsFile },
  });
  fs.rmSync(onlyPathsFile, { force: true });
  if (baseRes.status !== 0) throw new Error(`${caseId}: materialize base-target failed: ${baseRes.stderr.slice(0, 300)}`);

  const hashes = {
    caseId,
    mergeBase,
    pr_diff_sha256: sha256(prDiff),
    changed_files_sha256: sha256(changedFiles),
    requirements_sha256: sha256(`${meta.title}\n${meta.body}`),
  };
  if (caseSpec.frozen_hashes) {
    for (const [k, expected] of Object.entries(caseSpec.frozen_hashes)) {
      if (expected && hashes[k] && hashes[k] !== expected) {
        throw new Error(`${caseId}: ${k} mismatch (got ${hashes[k]}, expected ${expected})`);
      }
    }
  }
  fs.writeFileSync(path.join(caseDir, 'context-hashes.json'), JSON.stringify(hashes, null, 2));
  return hashes;
}

/**
 * Builds deterministic Arm A (production #142) and Arm B (Option 2) prompts for every workload
 * in pilot-manifest.json and validates coordinates, hashes, leak-freedom, and base-target paths.
 */
export function buildPilotWorkloads({ manifest = loadPilotManifest(), groundTruth = loadPilotGroundTruth(), workDir }) {
  const caseCache = new Map();
  const getCase = (caseId) => {
    if (!caseCache.has(caseId)) {
      const caseDir = path.join(workDir, caseId);
      const ctx = loadContext({ contextRoot: path.join(caseDir, '.review-context') });
      const pr = JSON.parse(fs.readFileSync(path.join(caseDir, '.review-context', 'pr.json'), 'utf8'));
      const hashes = JSON.parse(fs.readFileSync(path.join(caseDir, 'context-hashes.json'), 'utf8'));
      caseCache.set(caseId, { caseDir, ctx, pr, hashes });
    }
    return caseCache.get(caseId);
  };

  const leakTerms = groundTruth.leak_terms ?? [];
  return manifest.workloads.map((w, index) => {
    const caseSpec = manifest.cases[w.case];
    if (!caseSpec) throw new Error(`${w.id}: unknown case ${w.case}`);
    const { caseDir, ctx, pr, hashes } = getCase(w.case);
    const byPath = new Map(ctx.byPath);
    let assigned = w.files ?? [];
    let segment = null;

    if (w.segment) {
      const origChunk = ctx.byPath.get(w.segment.file);
      if (!origChunk) throw new Error(`${w.id}: no diff block for ${w.segment.file}`);
      const origLines = origChunk.text.split('\n').length;
      const totalTo = origChunk.endLine ?? (origChunk.startLine + origLines - 1);
      if (w.segment.from < origChunk.startLine || w.segment.to > totalTo || w.segment.from > w.segment.to) {
        throw new Error(`${w.id}: segment ${w.segment.from}-${w.segment.to} out of bounds [${origChunk.startLine}-${totalTo}]`);
      }
      const sliced = segmentChunk(origChunk, w.segment.from, w.segment.to);
      if (w.segment_sha256 && sha256(sliced.text) !== w.segment_sha256) {
        throw new Error(`${w.id}: segment text sha256 mismatch`);
      }
      byPath.set(w.segment.file, sliced);
      assigned = [w.segment.file];
      segment = { file: w.segment.file, from: w.segment.from, to: w.segment.to, totalFrom: origChunk.startLine, totalTo };
    }

    for (const file of assigned) {
      if (!byPath.has(file)) throw new Error(`${w.id}: ${file} is not an in-scope changed file`);
    }

    const { text, needsRead } = inlineDiffs({ assigned, byPath });
    if (needsRead.size > 0) {
      throw new Error(`${w.id}: pilot workloads must fit inline (${[...needsRead.keys()].join(', ')} needs Read)`);
    }

    const otherFiles = ctx.files.filter((f) => !assigned.includes(f));
    const promptA = buildPrompt({
      repo: caseSpec.repo,
      prNumber: pr.number,
      head: caseSpec.head_sha,
      round: 1,
      pr,
      assigned,
      diffText: text,
      needsRead,
      otherFiles,
      deleted: ctx.deleted,
      pendingBlockers: [],
      knownFindings: [],
      batchNo: index + 1,
      maxTurns: manifest.limits.maxTurns,
      segment,
      baseVersion: true,
    });

    const questions = buildVerificationQuestions({ assigned, byPath, otherFiles, baseVersion: true, segment });
    const promptB = applyOption2Focus(promptA, { assigned, byPath, otherFiles, baseVersion: true, segment });

    // Verify any referenced base-target/<path> in Option 2 questions actually exists on disk.
    const referencedBasePaths = [...new Set([...questions.join('\n').matchAll(/base-target\/([^\s),:]+)/g)].map((m) => m[1]))];
    const missingBasePaths = referencedBasePaths.filter((rel) => !fs.existsSync(path.join(caseDir, 'base-target', rel)));
    if (missingBasePaths.length > 0) {
      throw new Error(`${w.id}: Option 2 references non-existent base-target paths: ${missingBasePaths.join(', ')}`);
    }

    for (const term of leakTerms) {
      if (promptA.includes(term) || promptB.includes(term)) {
        throw new Error(`${w.id}: prompt contains frozen leak term "${term}"`);
      }
    }

    const diffSummary = diffLinesSummary(promptA, promptB);
    const diffBytes = assigned.reduce((sum, f) => sum + byPath.get(f).bytes, 0);
    return {
      workload: w,
      caseDir,
      caseSpec,
      hashes,
      assigned,
      segment,
      diffBytes,
      ignore: ctx.ignore,
      promptA,
      promptB,
      questions,
      referencedBasePaths,
      diffSummary,
    };
  });
}

/**
 * Runs full offline preflight across all expected (arm, workload) pairs (no model calls)
 * and archives nonce-stripped A/B prompt diffs and candidate questions to outDir.
 */
export function preflightPilot({ manifest = loadPilotManifest(), groundTruth = loadPilotGroundTruth(), workDir, outDir }) {
  const workloads = buildPilotWorkloads({ manifest, groundTruth, workDir });
  fs.mkdirSync(outDir, { recursive: true });
  const plannedRuns = [];
  for (const armKey of Object.keys(manifest.arms)) {
    for (const item of workloads) {
      plannedRuns.push({
        arm: armKey,
        arm_label: manifest.arms[armKey].label,
        workload: item.workload.id,
        case: item.workload.case,
        assigned: item.assigned,
        segment: item.segment,
        diff_bytes: item.diffBytes,
        question_count: armKey === 'B' ? item.questions.length : 0,
      });
    }
  }
  if (plannedRuns.length > manifest.ceiling.executions) {
    throw new Error(`planned runs (${plannedRuns.length}) exceed ceiling (${manifest.ceiling.executions})`);
  }

  for (const item of workloads) {
    const diffText = [
      `=== WORKLOAD ${item.workload.id} (${item.workload.case}, ${item.workload.kind}) ===`,
      `Assigned: ${item.assigned.join(', ')}`,
      `Segment: ${item.segment ? `${item.segment.file}:${item.segment.from}-${item.segment.to} of ${item.segment.totalFrom}-${item.segment.totalTo}` : 'none'}`,
      `Referenced base-target paths: ${item.referencedBasePaths.join(', ') || '(none)'}`,
      `Candidate Option 2 questions (${item.questions.length}):`,
      ...(item.questions.length ? item.questions : ['(none)']),
      '',
      '--- Nonce-stripped Arm B minus Arm A lines ---',
      ...item.diffSummary.addedInB.map((l) => `+ ${l}`),
      '--- Nonce-stripped Arm A minus Arm B lines ---',
      ...item.diffSummary.removedFromA.map((l) => `- ${l}`),
    ].join('\n');
    fs.writeFileSync(path.join(outDir, `prompt-diff-${item.workload.id}.txt`), diffText);
  }

  const report = {
    benchmark: manifest.benchmark,
    planned_executions: plannedRuns.length,
    ceiling_executions: manifest.ceiling.executions,
    workloads: workloads.map((item) => ({
      id: item.workload.id,
      case: item.workload.case,
      diff_bytes: item.diffBytes,
      hashes: item.hashes,
      segment: item.segment,
      option2_questions: item.questions,
      referenced_base_paths: item.referencedBasePaths,
      only_option2_differs: item.diffSummary.removedFromA.length === 0,
    })),
    planned_runs: plannedRuns,
  };
  fs.writeFileSync(path.join(outDir, 'preflight-report.json'), JSON.stringify(report, null, 2));
  return report;
}

function countDuplicateReads(readsMap) {
  if (!(readsMap instanceof Map)) return 0;
  let duplicates = 0;
  for (const entry of readsMap.values()) {
    const spans = [...(entry?.spans ?? [])].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let prevEnd = -1;
    for (const [from, to] of spans) {
      if (from <= prevEnd) duplicates += 1;
      if (to > prevEnd) prevEnd = to;
    }
  }
  return duplicates;
}

function extractExecutionMetrics(outcome, { assigned, wallMs }) {
  const meta = outcome?.meta ?? {};
  const timing = meta.timing ?? {};
  const turns = Array.isArray(timing.turns) ? timing.turns : [];
  const lastTurn = turns.length ? turns[turns.length - 1] : null;
  const parsed = outcome?.ok ? parseBatchOutput(outcome.structured) : { ok: false, value: null, error: outcome?.error ?? 'execution_failed' };
  const reads = outcome?.reads instanceof Map ? outcome.reads : new Map();
  const credited = parsed.ok ? creditedFiles({ assigned, coverage: parsed.value.coverage, needsRead: new Map(), reads }) : [];

  return {
    ok: Boolean(outcome?.ok),
    error_kind: outcome?.ok ? null : String(outcome?.errorKind ?? 'unknown'),
    parsed_valid: parsed.ok,
    covered_count: credited.length,
    assigned_count: assigned.length,
    coverage_complete: Boolean(parsed.ok && parsed.value?.coverage?.complete && credited.length === assigned.length),
    wall_ms: wallMs,
    api_ms: timing.api_ms ?? null,
    tool_ms: timing.tool_ms ?? null,
    turns: meta.num_turns ?? turns.length ?? null,
    last_turn_ms: lastTurn?.total_ms ?? null,
    last_turn_reasoning_tokens: lastTurn?.thoughts_tokens ?? lastTurn?.reasoning_tokens ?? null,
    input_tokens: meta.input_tokens ?? null,
    cache_read_input_tokens: meta.cache_read_input_tokens ?? null,
    output_tokens: meta.output_tokens ?? null,
    reasoning_tokens: meta.thoughts_tokens ?? null,
    cost_usd_nominal: typeof meta.cost_usd_nominal === 'number' ? meta.cost_usd_nominal : 0,
    duplicate_reads: countDuplicateReads(reads),
    parallel_utilization: 'NOT MEASURED',
    findings: parsed.ok ? parsed.value.findings : [],
    coverage: parsed.ok ? {
      complete: parsed.value.coverage.complete,
      reviewedPaths: [...parsed.value.coverage.reviewed],
      unreviewedPaths: [...parsed.value.coverage.unreviewed],
    } : null,
  };
}

/**
 * Executes the controlled pilot (or fake-runner simulation when runModel is injected).
 * Enforces execution ceiling, consecutive infrastructure failure stop rule, and per-arm nominal cost threshold.
 */
export async function runPilot({
  manifest = loadPilotManifest(),
  groundTruth = loadPilotGroundTruth(),
  workDir,
  outDir,
  arms = Object.keys(manifest.arms),
  env = process.env,
  runModel = null,
}) {
  if (!runModel) {
    if (env.BENCHMARK_LIVE !== '1' || env.BENCHMARK_APPROVAL !== manifest.approval.phrase) {
      throw new Error(`refusing live execution without BENCHMARK_LIVE=1 and exact approval phrase ${manifest.approval.phrase}`);
    }
  }

  const workloads = buildPilotWorkloads({ manifest, groundTruth, workDir });
  fs.mkdirSync(outDir, { recursive: true });
  const records = [];
  let totalExecutions = 0;

  for (const armKey of arms) {
    const armSpec = manifest.arms[armKey];
    if (!armSpec) throw new Error(`unknown arm ${armKey}`);
    let consecutiveInfraFailures = 0;
    let armNominalCost = 0;
    let stoppedReason = null;

    for (const item of workloads) {
      if (stoppedReason) {
        records.push({ arm: armKey, workload: item.workload.id, status: 'skipped', reason: stoppedReason });
        continue;
      }
      if (totalExecutions >= manifest.ceiling.executions) {
        stoppedReason = 'ceiling_executions_reached';
        records.push({ arm: armKey, workload: item.workload.id, status: 'skipped', reason: stoppedReason });
        continue;
      }
      if (armNominalCost >= manifest.stop.arm_nominal_cost_usd) {
        stoppedReason = 'arm_nominal_cost_threshold';
        records.push({ arm: armKey, workload: item.workload.id, status: 'skipped', reason: stoppedReason });
        continue;
      }

      totalExecutions += 1;
      const prompt = armSpec.prompt === 'option2' ? item.promptB : item.promptA;
      const providerEnv = {
        ...env,
        REVIEW_PROVIDER: manifest.model.provider,
        REVIEW_MODEL: manifest.model.model,
        REVIEW_EFFORT: manifest.model.effort,
        REVIEW_MAX_TURNS: String(manifest.limits.maxTurns),
        REVIEW_MAX_BUDGET_USD: String(manifest.limits.maxBudgetUsd),
        REVIEW_TIMEOUT_MS: String(manifest.limits.timeoutMs),
        REVIEW_FALLBACK_PROVIDER: '',
        REVIEW_CONTEXT_DIR: path.join(item.caseDir, '.review-context'),
        SAFE_REPO_DIR: path.join(item.caseDir, 'safe-target'),
        BASE_REPO_DIR: path.join(item.caseDir, 'base-target'),
      };

      const provider = await createProvider({ env: providerEnv, cwd: item.caseDir, runModel });
      provider.preflight();
      const t0 = Date.now();
      const outcome = await provider.run({ prompt, ignore: item.ignore, fallback: false, schema: RESULT_SCHEMA });
      const wallMs = Date.now() - t0;
      const metrics = extractExecutionMetrics(outcome, { assigned: item.assigned, wallMs });

      armNominalCost += metrics.cost_usd_nominal;
      if (!metrics.ok) {
        consecutiveInfraFailures += 1;
        if (consecutiveInfraFailures >= manifest.stop.consecutive_infrastructure_failures) {
          stoppedReason = 'consecutive_infrastructure_failures';
        }
      } else {
        consecutiveInfraFailures = 0;
      }

      records.push({
        arm: armKey,
        arm_label: armSpec.label,
        workload: item.workload.id,
        case: item.workload.case,
        status: metrics.ok ? 'completed' : 'technical_failure',
        ...metrics,
      });
    }
  }

  const blindExport = exportBlindResults(records);
  fs.writeFileSync(path.join(outDir, 'pilot-results.json'), JSON.stringify({ manifest_ceiling: manifest.ceiling, total_executions: totalExecutions, records }, null, 2));
  fs.writeFileSync(path.join(outDir, 'blind-results.json'), JSON.stringify(blindExport.blind, null, 2));
  fs.writeFileSync(path.join(outDir, 'unblind-key.json'), JSON.stringify(blindExport.key, null, 2));
  return { totalExecutions, records, blindExport };
}

/**
 * Strips arm identities from completed/failed execution records for blind scoring.
 */
export function exportBlindResults(records) {
  const blind = [];
  const key = [];
  records.forEach((rec, idx) => {
    const blindId = `BLIND-${String(idx + 1).padStart(2, '0')}`;
    const { arm, arm_label, ...rest } = rec;
    blind.push({ blind_id: blindId, ...rest });
    key.push({ blind_id: blindId, arm, arm_label: arm_label ?? null, workload: rec.workload });
  });
  return { blind, key };
}

/**
 * Scores blind execution records against frozen ground truth, separating technical failures,
 * uncovered targets, P0-P2 detections, P3 findings, and clean-control false positives.
 */
export function scoreBlindResults(blindRecords, groundTruth = loadPilotGroundTruth()) {
  const cleanSet = new Set((groundTruth.clean_controls ?? []).map((c) => c.workload));
  return blindRecords.map((rec) => {
    const targets = (groundTruth.defects ?? []).filter((d) => d.workload === rec.workload);
    const findings = rec.findings ?? [];
    const p0p2 = findings.filter((f) => ['P0', 'P1', 'P2'].includes(f.severity));
    const p3 = findings.filter((f) => f.severity === 'P3');

    if (rec.status === 'skipped' || rec.status === 'technical_failure') {
      return {
        blind_id: rec.blind_id,
        workload: rec.workload,
        outcome: rec.status,
        targets: targets.map((t) => t.id),
        p0_p2_reported: 0,
        p3_reported: 0,
        clean_control_fp: 0,
      };
    }

    const matchedTargets = targets.filter((t) => findings.some((f) => f.path === t.path)).map((t) => t.id);
    const outcome = !rec.coverage_complete
      ? 'not_covered'
      : (cleanSet.has(rec.workload) ? (p0p2.length > 0 ? 'false_positive' : 'clean_pass') : 'completed');

    return {
      blind_id: rec.blind_id,
      workload: rec.workload,
      outcome,
      coverage_complete: rec.coverage_complete,
      targets: targets.map((t) => t.id),
      path_matched_targets: matchedTargets,
      p0_p2_reported: p0p2.length,
      p3_reported: p3.length,
      clean_control_fp: cleanSet.has(rec.workload) ? p0p2.length : 0,
    };
  });
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k.startsWith('--')) args[k.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseCliArgs(rest);
  const manifest = loadPilotManifest();
  const workDir = path.resolve(args.work ?? '.pilot-work');
  const outDir = path.resolve(args.out ?? '.pilot-out');

  if (cmd === 'prepare') {
    const caseId = args.case;
    const target = path.resolve(args.target);
    if (!caseId || !manifest.cases[caseId]) throw new Error('specify --case <transport_all|pr_bot_119|pr_bot_137> and --target <repoDir>');
    const res = prepareCase({ caseId, caseSpec: manifest.cases[caseId], targetRepoDir: target, workDir });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'preflight') {
    const report = preflightPilot({ manifest, workDir, outDir });
    console.log(JSON.stringify({ planned_executions: report.planned_executions, workloads: report.workloads.map((w) => ({ id: w.id, questions: w.option2_questions.length, only_option2_differs: w.only_option2_differs })) }, null, 2));
  } else if (cmd === 'run') {
    const arms = args.arm ? [args.arm] : Object.keys(manifest.arms);
    const res = await runPilot({ manifest, workDir, outDir, arms });
    console.log(JSON.stringify({ total_executions: res.totalExecutions, records: res.records.map((r) => ({ arm: r.arm, workload: r.workload, status: r.status, reason: r.reason ?? null })) }, null, 2));
  } else {
    console.error('Usage: node benchmark/review-quality/pilot-runner.mjs <prepare|preflight|run> [--work <dir>] [--out <dir>] [--case <id> --target <repo>] [--arm A|B]');
    process.exit(1);
  }
}
