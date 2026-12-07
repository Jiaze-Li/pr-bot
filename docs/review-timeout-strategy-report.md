# Exploration Timeouts and Review Execution Strategy — Diagnosis Report

Read-only diagnosis for [review-timeout-strategy-task.md](review-timeout-strategy-task.md) on baseline `edb6ea5` (post-#163). No production code, schemas, prompts, budgets, or configs were changed, and no paid model calls were made.

## Executive Summary & Classification

Small single-batch PRs take 8–10 minutes (`516–589 s` in #162; `~500 s` in `pr-bot#163` run `47767251352`) because **two full executions run in series**: a slow DeepSeek primary attempt hits the `320 s` exploration cutoff, spends up to `160 s` finalizing, is **unconditionally discarded** by the host (`wall_time`), and then triggers a `64–190 s` Gemini fallback.

| Factor | Classification | Mechanism & Evidence |
|---|---|---|
| **160 s finalization + unconditional `wall_time` discard** | **Local Execution Policy** (dominant latency amplifier) | `explorationDeadline` reserves `160 s` for Stage B finalization, but `evaluateExecution` unconditionally marks `exploration_stop_reason === 'wall_time'` as `usable: false`. In 3 of 7 `wall_time` cases (`47736583288`, `47751261454`, `47767251352`), DeepSeek returned a schema-valid `ok: true` result after `363–441 s` and was still discarded. |
| **DeepSeek `high` effort / OpenCode Go per-turn latency** | **Provider / Configuration** (primary trigger of `wall_time`) | In the 7 `wall_time` cases, DeepSeek hit `320 s` after `6–14` total turns (`<=12` exploration turns, `~27–53 s/turn` across `320 s`), compared with `66–294 s` (median `155 s`) for `voluntary` finishes. Per-turn API vs reasoning vs tool split is unlogged in pre-#163 runs. |
| **12-turn tool loop on inlined small diffs** | **Review Execution Paradigm** (secondary contributor) | `buildLitePrompt` already inlines the full assigned diff, requirements, verification evidence, and prior blockers, yet DeepSeek defaults to `high` effort and up to `12` exploration turns (median `21` tool calls) even on single-batch PRs. |
| **Instruction/schema mismatch & Stage A/B mismatch** | **Implementation Defect** | The #162 instruction/schema mismatch (`15/118` malformed outputs) was fixed in #163 (unmeasured in live runs). One minor edge case remains: Turn 1 hitting `320 s` throws `timeout` immediately without Stage B (`turns > 1` guard in `deepseek-provider.mjs:220` / `gemini-provider.mjs:173`), whereas Turn 2+ enters Stage B only to be discarded if `wall_time` is set. |

---

## 1. End-to-End Execution, Cutoff, Evaluation, and Fallback Path

Code references: `scripts/review-lite.mjs` (`DEFAULT_LIMITS`, `runBatch`), `scripts/provider-common.mjs` (`explorationTurnLimit`, `explorationDeadline`, `finishReviewText`), `scripts/deepseek-provider.mjs` (`runDeepSeek`), `scripts/gemini-provider.mjs` (`runGemini`), `scripts/review-lite-output.mjs` (`evaluateExecution`, `salvageItems`, `evaluateRepairedExecution`).

1. **Budgets (`DEFAULT_LIMITS` in `review-lite.mjs:16`)**: `maxTurns = 14`, `maxBudgetUsd = 0.5`, `timeoutMs = 480_000` (8 min).
   - `explorationTurnLimit(14) = 12` exploration turns (`provider-common.mjs:256`), reserving 1 final turn + 1 repair turn.
   - `explorationDeadline(startedAt, startedAt + 480_000) = startedAt + 320_000` (`provider-common.mjs:260`), reserving **160 s** for Stage B.
2. **Stage A (`explore`)**:
   - **Between turns**: If `turns > 0 && Date.now() >= exploreUntil`, sets `exploration_stop_reason = 'wall_time'` and breaks to Stage B (`deepseek-provider.mjs:209`, `gemini-provider.mjs:167`).
   - **Mid-request**: `call()`/`send()` sets `AbortSignal.timeout(exploreUntil - Date.now())`. If an in-flight request hits `320 s` (and `Date.now() < deadline` and external `signal` is not aborted), `turns > 1` catches `error.explorationTimeout`, sets `exploration_stop_reason = 'wall_time'`, and breaks to Stage B (`deepseek-provider.mjs:220`, `gemini-provider.mjs:173`). If `turns === 1`, it throws a hard `timeout` failure.
   - **Other Stage A exits**: `voluntary` (no tool calls, `stop`), `unknown`, `truncated` (DeepSeek `length` -> Stage B recovery; Gemini `MAX_TOKENS` -> immediate `malformed` failure), `tool_call_limit` (`> maxTurns * 4 = 56` -> `turns` failure), `context_limit` (Gemini only -> Stage B), or `turn_limit` (12 turns completed -> Stage B).
3. **Stage B (`final` / `recovery` / `repair`)**:
   - Uses the full `deadline` (`480 s` total, remaining `~160 s`). DeepSeek disables tools (`tool_choice: 'none'`), lowers `reasoning_effort` to `'low'`, and sets `response_format: { type: 'json_object' }`. Gemini omits `tools` and enforces `responseJsonSchema`.
   - `finishReviewText` (`provider-common.mjs:262–280`) makes up to 1 final request plus 1 internal repair request (`lengthRepairPlan` or `missingCorePlan`), or 1 DeepSeek `truncation_recovery` request (which disables internal repair). Exceeding `480 s` returns `ok: false, errorKind: 'timeout'`.
4. **Host Evaluation & Salvage (`evaluateExecution` in `review-lite-output.mjs:256–284`)**:
   - `hardFailure = !outcome?.ok || outcome?.errorKind !== 'none' || meta.exploration_stop_reason === 'wall_time' || meta.truncation_recovery`.
   - **Result**: Any `wall_time` or `truncation_recovery` attempt is unconditionally `usable: false` (`outcome: 'wall_time_discarded'` when `ok: true`, `outcome: 'adapter_failed'` when `ok: false`), skips host `provider.repair`, emits a `timeout` warning (`review-lite.mjs:550`), salvages valid `findings` and `STILL_OPEN` IDs (`salvageItems`, `review-lite-output.mjs:230–254`), and triggers Attempt 2 (`gemini`).
   - **Invariant protected by `wall_time`**: Verified in `tests/review-lite-run.test.mjs:93–95` (`// Turn-limit finish is usable; wall_time is not`). Unlike `turn_limit` (all 12 exploration turns completed), `wall_time` means exploration was interrupted mid-flight (sometimes at 6–10 turns) and cannot be trusted to certify `complete: true` -> `READY`.
5. **Cancellation**: `scopePollMs` (`30 s`) aborts `ac.signal` on `pr_inactive`, `head_changed`, `requirements_changed`, or `findings_overflow`. `executionDiagnostics` labels these `cancelled` rather than `timeout`.

---

## 2. Run Logs & Empirical Observations (#162 CSV + Pre-#163 Runs)

- **Post-#163 (`edb6ea5`) sample**: **0 runs** exist on `review.yml` at the time of inspection. The two newest runs (`47767578018` on `pr-bot#162` [noop: closed/draft] and `47767251352` on `pr-bot#163`) both ran on `b839cd2` (pre-#163).
- **New `wall_time_valid_discarded` case (`47767251352`, `pr-bot#163`)**: Single-batch DeepSeek hit `wall_time` at 10 turns / 15 tool calls (`~426 s`), returned `ok: true`, was discarded, and Gemini ran 13 turns / 12 tool calls (`~69 s`) -> `READY`.
- **#162 Dataset (`docs/provider-performance-attempts.csv`, 144 attempts across 32 runs)**:
  - Single-batch without fallback (`n=6`): `69–308 s` (median `223 s`).
  - Single-batch with fallback (`n=5` in #162 + `47767251352`): `516–589 s` (median `555 s` in #162; `~500 s` in `47767251352`).
  - DeepSeek timed `review` attempts (`n=68`):
    - `voluntary` (`n=24`): `4–13` turns, `66–294 s` (median `155 s`).
    - `turn_limit` (`n=37`): all `13` turns, `78–449 s` (median `186 s`).
    - `wall_time` (`n=6` in #162): `6, 8, 12, 13, 13, 14` total turns, `363–483 s` (median `431.5 s`). Five of six were single-batch (`SpinLab#301` `391 s`, `SpinLab#302` `441 s` & `422 s`, `pr-bot#160` `478 s`, `agent-delivery#50` `483 s`); 2 returned `ok: true` and were discarded, 4 failed in Stage B (`478 s` and `483 s` hit the `480 s` hard deadline; `391 s` and `422 s` failed earlier for unlogged reasons).

---

## 3. Observable Review Actions & Instrumentation Status

- **Established unknown**: Pre-#163 `lite_execution` logs contain only aggregate `{turns_used, tool_calls, exploration_stop_reason, ok}`—no per-turn timing, no tool names/paths, and no error text. Therefore, **redundant reads, repeated searches, and the API-vs-tool split cannot be observed in existing logs**.
- **Already added in #163 (awaiting live runs)**: `executionDiagnostics` (`review-lite.mjs:141–178`) now logs `api_ms`, `tool_ms`, `requests`, `slowest_turn`, `slowest_ms`, `slowest_phase`, `last_outcome`, `outcome`, `rejection_codes`, tokens, and `cost_usd_nominal`.
- **Minimal safe extra instrumentation (if needed after #163)**: Aggregate tool-type counts and duplicate-read counts per execution (e.g., `{Read: n, Grep: m, Glob: k, duplicate_reads: d}`), with zero paths, prompts, or outputs.

---

## 4. Architecture & Paradigm Fit

Native verification (`npm test`, `cua-driver`, etc.) is the primary correctness gate; PRBot's role is **bounded independent risk discovery**, not exhaustive auditing.
- `buildLitePrompt` (`review-lite.mjs:106–124`) already provides the full assigned diff, changed file list, requirements, verification summary, and prior blockers, and explicitly instructs: *"Do not re-read inlined diffs. Return JSON as soon as necessary examination is complete."*
- Running `DEEPSEEK_REASONING_EFFORT=high` with up to 12 exploration turns and a `320 s` budget creates a mismatch for small single-batch PRs when turns cost `30–55 s` each: the model can exhaust `320 s` before finishing exploration, even though the full diff was inlined from turn 1.
- However, removing tools entirely (single-shot diff-only) risks missing cross-file call sites, caller invariants, and un-inlined prior blocker context. A **diff-first / lighter-effort** posture (e.g., `low`/`medium` effort on small single-batch PRs, or tighter exploration cap) preserves targeted tool verification while reducing per-turn latency.

---

## 5. Timeout Policy Options Comparison

| Option | Behavior at `320 s` `wall_time` | Latency Savings (on `wall_time` runs) | Finding Loss / `STILL_OPEN` / Blocker Retention | Coverage & No-False-`READY` Safety | Fallback Cost |
|---|---|---|---|---|---|
| **A. Status quo** | Run Stage B (up to `160 s`), then unconditionally discard `usable: false`, salvage findings + `unusableStillOpen`, run Gemini fallback. | `0 s` (`363–483 s` + `64–190 s` = `427–673 s`). | Preserves salvaged findings & `unusableStillOpen` when Stage B finishes `<480 s` (3/7 cases). | Safe: never marks `READY` from `wall_time`. | Always pays Gemini fallback. |
| **B. Skip Stage B at `320 s` & fallback immediately** | Abort/skip Stage B on `wall_time`, go straight to Gemini fallback at `320 s`. | **Saves `43–163 s`** (observed `363–483 s` -> `320 s` + `64–190 s` = `384–510 s`). | **Loses** salvaged findings & `unusableStillOpen` from DeepSeek's `6–14` turns (would have lost `SpinLab#302` `441 s` salvage). | Safe: Gemini produces full usable attempt. | Always pays Gemini fallback; saves DeepSeek Stage B tokens. |
| **C. Bounded salvage-only finalization (`~30–45 s`)** | On `wall_time`, allow one `low`-effort finalization with a `30–45 s` cap solely for `salvageItems`, then fallback. | **Saves `~115–130 s`** vs `480 s` ceiling (observed `0–133 s` across `wall_time` runs; caps DeepSeek at `~350–365 s`). | Preserves `findings` and `STILL_OPEN` salvage in most cases without risking `480 s` hard timeouts. | Safe: `wall_time` still cannot issue `READY` or `FIXED`/`REFUTED`. | Always pays Gemini fallback. |
| **D. Accept `wall_time` `ok: true` as `usable: true, partial: true`** | Trust schema-valid `wall_time` output without fallback. | Saves Gemini (`64–190 s`) on `ok: true` cases (3/7). | Full `prior_findings` verdicts accepted. | **UNSAFE under current `review-lite.mjs:643`**: `partial` still concludes `READY` if `hasBlocker === false`! Requires contract change to block `READY` on `partial` or require fallback when `complete: false`. | Saves fallback only when `ok: true`, but `4/7` `wall_time` cases failed Stage B anyway (`ok: false`). |
| **E. Lower `explorationDeadline` / tune effort (`medium` or `low`)** | Keep Stage B, but reduce `high` effort or exploration time (`240 s` + `120 s`). | Potential `80–240 s` savings if turns complete faster; risk of hitting `wall_time` earlier if `high` effort stays slow. | Risk of shallower exploration if effort is too low; needs #163 per-turn data first. | Safe if `wall_time` rule stays intact. | Reduces fallback rate only if primary finishes `<240 s`. |

---

## Recommendation & Next Decisions

1. **Immediate policy fix (low risk, high certainty): Option C (or Option B if simplicity is preferred)** — Stop spending up to `160 s` on a `wall_time` attempt that `evaluateExecution` will unconditionally discard. **Recommended: Option C (bounded `30–45 s` salvage-only finalization + immediate fallback)**, or **Option B** (zero-second skip to fallback) if you prefer maximum simplicity over salvaging partial DeepSeek findings. Both eliminate the `~120–160 s` dead-end without weakening `no false READY`.
2. **Wait for #163 diagnostics before tuning effort/timeouts (Option E)**: `edb6ea5` just landed `api_ms`, `tool_ms`, `slowest_turn`, and `thoughts_tokens`. Inspect the next 10–20 live `review.yml` runs to see whether DeepSeek's `30–55 s/turn` comes from `thoughts_tokens` (`high` effort) or OpenCode Go queueing (`headers_ms`).
3. **Owner decisions required before implementation**:
   - **Decision 1 (Timeout policy)**: Choose **Option C** (bounded `30–45 s` salvage-only finalization on `wall_time`), **Option B** (skip Stage B at `320 s` and fallback immediately), or **Status Quo** while #163 data accumulates.
   - **Decision 2 (Effort / paradigm)**: Authorize whether to test `DEEPSEEK_REASONING_EFFORT=medium` (or `low` for single-batch PRs) once #163's first 10–20 live runs show the `api_ms` / `thoughts_tokens` breakdown.
