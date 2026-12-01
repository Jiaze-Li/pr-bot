// Isolated, bounded timing experiment for one pull request HEAD. NOT part of the review path and never run by CI
// automatically: it is started by hand (workflow_dispatch input `perf_trace`, or locally) and spends real model quota.
//
//   PERF_REPO=owner/repo PERF_PR=254 PERF_HEAD=<sha or prefix> PERF_MAX_EXECUTIONS=3 PERF_OUT=perf-out \
//   OPENCODE_GO_API_KEY=... node scripts/perf-trace.mjs
//
// It runs the real executor (planning, batching, provider, tool gateway, validation) against a pinned HEAD with an
// in-memory GitHub client: PR data is read once, nothing is ever written to the pull request (no comment, no commit
// status), and the production state comment is neither read nor modified. Model executions are hard-capped by wrapping
// provider.run; after the cap no request is sent. The output holds numbers and enums only (per-turn timing, tokens,
// outcomes): no source, prompts, findings or model text.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createProvider, loadContext, runReview } from './review.mjs';
import { BOT_LOGIN } from './review-contract.mjs';

const API = 'https://api.github.com';

function git(cwd, args, { input } = {}) {
  const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).slice(0, 300)}`);
  return r.stdout;
}

async function ghGet(url, token) {
  const response = await fetch(`${API}${url}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pr-bot-perf-trace', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`GitHub API GET ${url} failed (HTTP ${response.status})`);
  return response.json();
}

// In-memory stand-in for the GitHub client: reads are a pinned snapshot, every write stays in memory.
export function createIsolatedGithub({ snapshot, botLogin }) {
  const comments = [];
  const writes = [];
  return {
    comments, writes,
    async getPr() { return { ...snapshot.pr }; },
    async getMergeBase() { return snapshot.mergeBase; },
    async getRevisionComparison() { throw new Error('isolated experiment: no prior baseline exists'); },
    async readRecords() { return comments.map((c) => ({ ...c })); },
    async getComment(id) { return { ...comments.find((c) => c.id === String(id)) }; },
    async createComment(body) {
      const id = String(1000 + comments.length);
      comments.push({ id, source: 'issue', login: botLogin, type: 'Bot', body });
      writes.push('createComment');
      return id;
    },
    async patchComment(id, body) { comments.find((c) => c.id === String(id)).body = body; writes.push('patchComment'); },
    async postStatus() { writes.push('postStatus'); },
  };
}

// Counts and caps real model executions. After the cap it answers locally with an unavailable result, so no request is
// ever sent and the executor stops cleanly.
export function capExecutions(provider, maxExecutions, onExecution) {
  let started = 0;
  return {
    get started() { return started; },
    wrapped: Object.create(provider, {
      run: {
        value: async (args) => {
          if (started >= maxExecutions) return { ok: false, errorKind: 'unavailable', error: 'experiment execution cap reached', meta: {} };
          started += 1;
          const index = started;
          const t0 = Date.now();
          const outcome = await provider.run(args);
          onExecution({ index, wall_ms: Date.now() - t0, ok: Boolean(outcome?.ok), error_kind: outcome?.ok ? null : String(outcome?.errorKind ?? 'unknown'), meta: outcome?.meta ?? {} });
          return outcome;
        },
      },
    }),
  };
}

const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

// Pure analysis of the collected executions (also what the tests exercise).
export function analyze(executions, { wallMs = null } = {}) {
  const rows = executions.map((e) => {
    const t = e.meta?.timing ?? null;
    const turns = t?.turns ?? [];
    const slow = turns.reduce((best, x) => ((x.total_ms ?? -1) > (best?.total_ms ?? -1) ? x : best), null);
    return {
      execution: e.index, wall_ms: e.wall_ms, ok: e.ok, error_kind: e.error_kind,
      turns: e.meta?.num_turns ?? null, tool_calls: e.meta?.tool_calls ?? null,
      api_ms: t?.api_ms ?? null, tool_ms: t?.tool_ms ?? null, other_ms: t ? Math.max(0, e.wall_ms - t.api_ms - t.tool_ms) : null,
      input_tokens: e.meta?.input_tokens ?? null, output_tokens: e.meta?.output_tokens ?? null, reasoning_tokens: e.meta?.thoughts_tokens ?? null,
      cached_tokens: e.meta?.cache_read_input_tokens ?? null, cost_usd_nominal: e.meta?.cost_usd_nominal ?? null,
      last_outcome: t?.last_outcome ?? null, slowest_turn: slow ? { turn: slow.turn, phase: slow.phase, ms: slow.total_ms, outcome: slow.outcome, output_tokens: slow.output_tokens } : null,
      format_repair: e.meta?.format_repair ?? null, truncation_recovery: e.meta?.truncation_recovery ?? null,
      turn_rows: turns,
    };
  });
  const allTurns = rows.flatMap((r) => r.turn_rows.map((t) => ({ ...t, execution: r.execution })));
  const okTurns = allTurns.filter((t) => t.outcome === 'ok' && t.output_tokens > 0 && t.total_ms > 0);
  const failedTurns = allTurns.filter((t) => t.outcome !== 'ok');
  const totalWall = sum(rows.map((r) => r.wall_ms));
  const totalApi = sum(rows.map((r) => r.api_ms));
  const totalTool = sum(rows.map((r) => r.tool_ms));
  const timeoutWall = sum(failedTurns.filter((t) => String(t.outcome).startsWith('timeout')).map((t) => t.total_ms));
  const outTok = sum(okTurns.map((t) => t.output_tokens));
  const okMs = sum(okTurns.map((t) => t.total_ms));
  return {
    experiment_wall_ms: wallMs, model_wall_ms: totalWall, api_ms: totalApi, tool_ms: totalTool,
    api_share_pct: pct(totalApi, totalWall), tool_share_pct: pct(totalTool, totalWall),
    timeout_ms: timeoutWall, timeout_share_pct: pct(timeoutWall, totalWall),
    failed_turns: failedTurns.map((t) => ({ execution: t.execution, turn: t.turn, phase: t.phase, outcome: t.outcome, total_ms: t.total_ms, headers_ms: t.headers_ms, budget_left_ms: t.budget_left_ms, request_bytes: t.request_bytes })),
    ok_turns: okTurns.length,
    // Observed end-to-end generation rate over successful turns: includes any queueing, so it is an upper bound on cost per token.
    ms_per_output_token: outTok > 0 ? Math.round((okMs / outTok) * 10) / 10 : null,
    median_turn_ms: median(okTurns.map((t) => t.total_ms)),
    max_request_bytes: Math.max(0, ...allTurns.map((t) => t.request_bytes ?? 0)),
    repair_or_recovery_turns: allTurns.filter((t) => t.phase === 'repair' || t.phase === 'recovery').length,
    tokens: { input: sum(rows.map((r) => r.input_tokens)), output: sum(rows.map((r) => r.output_tokens)), reasoning: sum(rows.map((r) => r.reasoning_tokens)), cached: sum(rows.map((r) => r.cached_tokens)) },
    cost_usd_nominal: rows.every((r) => r.cost_usd_nominal === null) ? null : Math.round(sum(rows.map((r) => r.cost_usd_nominal)) * 1e4) / 1e4,
    executions: rows,
  };
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function renderMarkdown(summary, meta) {
  const sec = (ms) => (ms === null || ms === undefined ? 'unknown' : `${(ms / 1000).toFixed(1)}s`);
  const lines = [
    `### Timing experiment: ${meta.repo}#${meta.pr} @ ${meta.head.slice(0, 8)}`,
    `Executions started: ${meta.executionsStarted}/${meta.maxExecutions}. Model wall ${sec(summary.model_wall_ms)} (API ${sec(summary.api_ms)} = ${summary.api_share_pct}%, tools ${sec(summary.tool_ms)} = ${summary.tool_share_pct}%, timed-out requests ${sec(summary.timeout_ms)} = ${summary.timeout_share_pct}%).`,
    `Successful-turn rate: ${summary.ms_per_output_token ?? 'unknown'} ms per output token (includes any queueing); median turn ${sec(summary.median_turn_ms)}; repair/recovery turns ${summary.repair_or_recovery_turns}.`,
    `Tokens in/out/reasoning/cached: ${summary.tokens.input}/${summary.tokens.output}/${summary.tokens.reasoning}/${summary.tokens.cached}; nominal cost ${summary.cost_usd_nominal ?? 'unknown'} USD. Provider cannot report queue / first-token / reasoning split (non-streaming).`,
    '', '| exec | wall | ok | error | turns | api | tools | slowest turn | in tok | out tok |', '|---|---|---|---|---|---|---|---|---|---|',
    ...summary.executions.map((r) => `| ${r.execution} | ${sec(r.wall_ms)} | ${r.ok} | ${r.error_kind ?? ''} | ${r.turns ?? '?'} | ${sec(r.api_ms)} | ${sec(r.tool_ms)} | ${r.slowest_turn ? `#${r.slowest_turn.turn} ${r.slowest_turn.phase} ${sec(r.slowest_turn.ms)} ${r.slowest_turn.outcome}` : 'n/a'} | ${r.input_tokens ?? '?'} | ${r.output_tokens ?? '?'} |`),
  ];
  if (summary.failed_turns.length) {
    lines.push('', 'Failed requests:', ...summary.failed_turns.map((t) => `- exec ${t.execution} turn ${t.turn} (${t.phase}): ${t.outcome} after ${sec(t.total_ms)}; headers ${sec(t.headers_ms)}; budget left at start ${sec(t.budget_left_ms)}; request ${t.request_bytes} bytes`));
  }
  return lines.join('\n');
}

async function main() {
  const env = process.env;
  const repo = env.PERF_REPO;
  const pr = Number(env.PERF_PR);
  const pin = (env.PERF_HEAD ?? '').toLowerCase();
  const maxExecutions = Number(env.PERF_MAX_EXECUTIONS ?? 3);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !Number.isInteger(pr) || pr <= 0 || !/^[0-9a-f]{7,40}$/.test(pin)) throw new Error('PERF_REPO, PERF_PR and PERF_HEAD are required');
  if (!Number.isInteger(maxExecutions) || maxExecutions < 1 || maxExecutions > 3) throw new Error('PERF_MAX_EXECUTIONS must be 1..3');
  const out = path.resolve(env.PERF_OUT ?? 'perf-out');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const token = env.GH_TOKEN || env.GITHUB_TOKEN || '';
  const started = Date.now();

  // 1. Pin the PR snapshot. A moved HEAD aborts: the experiment must measure exactly one input.
  const prJson = await ghGet(`/repos/${repo}/pulls/${pr}`, token);
  const head = prJson.head.sha;
  if (!head.startsWith(pin)) throw new Error(`PR HEAD is ${head.slice(0, 8)}, not the pinned ${pin}; aborting`);
  if (prJson.state !== 'open' || prJson.draft) throw new Error('PR is not open and ready');
  const baseSha = prJson.base.sha;
  const mergeBase = (await ghGet(`/repos/${repo}/compare/${baseSha}...${head}`, token)).merge_base_commit?.sha;
  if (!/^[0-9a-f]{40}$/.test(mergeBase ?? '')) throw new Error('no valid merge base');

  // 2. Build the same context the review workflow builds.
  const target = path.join(out, 'target');
  const ctx = path.join(out, '.review-context');
  const safe = path.join(out, 'safe-target');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(ctx, { recursive: true });
  git(target, ['init', '-q']);
  git(target, ['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
  git(target, ['fetch', '-q', '--no-tags', '--depth=1', 'origin', head]);
  git(target, ['checkout', '-q', '--detach', head]);
  git(target, ['fetch', '-q', '--no-tags', '--depth=1', 'origin', mergeBase]);
  const diffArgs = ['--no-ext-diff', '--no-textconv'];
  fs.writeFileSync(path.join(ctx, 'pr.diff'), git(target, ['diff', ...diffArgs, '--unified=3', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'changed-files.txt'), git(target, ['diff', ...diffArgs, '--name-only', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'diff-stat.txt'), git(target, ['diff', ...diffArgs, '--stat', mergeBase, head]));
  fs.writeFileSync(path.join(ctx, 'merge-base.txt'), `${mergeBase}\n`);
  let ignore = '';
  try { ignore = git(target, ['show', `${mergeBase}:.reviewbotignore`]).slice(0, 20000); } catch { /* no ignore file */ }
  fs.writeFileSync(path.join(ctx, 'ignore-patterns.txt'), ignore);
  fs.writeFileSync(path.join(ctx, 'pr.json'), JSON.stringify({ number: pr, title: prJson.title, body: prJson.body ?? '', baseRefOid: baseSha, headRefOid: head }));
  const mat = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'materialize-safe-tree.mjs')], {
    env: { ...env, SOURCE_REPO_DIR: target, OUTPUT_DIR: safe, REVIEW_CONTEXT_DIR: ctx, HEAD_SHA: head }, cwd: target, encoding: 'utf8',
  });
  if (mat.status !== 0) throw new Error(`materialize failed: ${String(mat.stderr).slice(0, 300)}`);

  // 3. Run the real executor on an in-memory GitHub client with a capped provider.
  const runEnv = {
    ...env, TARGET_REPO: repo, PR_NUMBER: String(pr), HEAD_SHA: head, BASE_SHA: baseSha, GH_TOKEN: 'unused-in-isolated-run', STATUS_TOKEN: '',
    EXPECTED_REVIEW_AUTHOR: BOT_LOGIN, REVIEW_PROVIDER: 'deepseek', REVIEW_FALLBACK_PROVIDER: '', CONTINUATION_ATTEMPT: '',
    SAFE_REPO_DIR: safe, REVIEW_CONTEXT_DIR: ctx,
  };
  const snapshot = { pr: { state: prJson.state, draft: false, head_sha: head, base_sha: baseSha, title: prJson.title ?? '', body: prJson.body ?? '' }, mergeBase };
  const github = createIsolatedGithub({ snapshot, botLogin: BOT_LOGIN });
  const provider = await createProvider({ env: runEnv });
  const executions = [];
  const capped = capExecutions(provider, maxExecutions, (e) => executions.push(e));
  const logs = [];
  const log = (line) => { logs.push(String(line)); console.log(line); };
  const outcome = await runReview({ env: runEnv, github, provider: capped.wrapped, loadCtx: () => loadContext({ contextRoot: ctx }), log });

  // 4. Collect. Only numbers and enums leave this function.
  const summary = analyze(executions, { wallMs: Date.now() - started });
  const meta = { repo, pr, head, mergeBase, maxExecutions, executionsStarted: capped.started, runAction: outcome.action, runStatus: outcome.status ?? null, githubWrites: 0, inMemoryWrites: github.writes.length };
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ meta, summary }, null, 1));
  fs.writeFileSync(path.join(out, 'summary.md'), `${renderMarkdown(summary, meta)}\n`);
  fs.writeFileSync(path.join(out, 'diagnostics.log'), `${logs.filter((l) => l.startsWith('REVIEW_DIAGNOSTICS ')).join('\n')}\n`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.rmSync(safe, { recursive: true, force: true });
  fs.rmSync(ctx, { recursive: true, force: true });
  console.log(`\n${renderMarkdown(summary, meta)}`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderMarkdown(summary, meta)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
