# Align provider output instructions with v3 and expose execution diagnostics

Baseline: `b839cd2db5ba1719ce6f36e5518e0e296bb53498` (main after #161). Research: [#162](https://github.com/Jiaze-Li/pr-bot/pull/162), report at [84f23bb](https://github.com/Jiaze-Li/pr-bot/blob/84f23bb8c1bb5a779c5ff773c8b55b9fab89dcaf/docs/provider-performance-study-report.md). #162 is a separate documentation-only Draft; this implementation can proceed independently from main, with no changes to its report.

## Owner decision

Fix the demonstrated instruction/schema mismatch and make existing execution diagnostics observable. Keep provider order, model/effort, all time/turn/token/budget limits, fallback rules, wall-time result usability, scope, identity and coverage semantics unchanged. No new paid calls or monitoring subsystem.

Research baseline (32 completed review runs; two-day census): DeepSeek 96/118 usable non-cancelled review attempts, 15/118 classified malformed (12 inferred rather than directly logged), 6/12 usable single-batch attempts. Completed single-batch review-step median 223 s without fallback (n=6), 555 s with fallback (n=5). Association is not causal; the instruction conflict is established, its responsibility for individual historical failures is not. Gemini is only observed as fallback, so quality/cost and a primary-model comparison are not established.

## Scope

1. **Correct actual API provider instructions.** Inspect the initial schema instructions, forced finalization/recovery and format-repair instructions (including shared provider-common paths) against the real LITE_RESULT_SCHEMA and assigned-blocker ref contract. Remove retired coverage, reviewedPaths/unreviewedPaths, revision_impact, optional prior_findings and other obsolete output shape instructions from active v3 execution. Require findings, prior_findings (empty when no assignments) and complete; when complete=false identify assigned unexamined paths in not_examined. Historical verdicts must carry their assigned id/ref and issue-specific note. Examples must be valid under the actual schema and host validation in the context for which they are shown; example claims are illustrative only. Prefer one compact schema-derived or v3-specific instruction source, not another compatibility branch. Cover DeepSeek and shared finalization used by Gemini; do not change review judgment policy or relax validators, repair floor, truncation/fallback or salvage behavior to accept old outputs.
2. **Extend existing lite_execution diagnostics, not a new log system.** Preserve existing fields and add bounded, machine-readable per-execution duration, provider/model identity (resolved when available), error kind, actual host usability/rejection reason (distinguish adapter ok from host accepted), stop/cancellation classification, available token totals/breakdown, nominal cost and source when available, and a compact useful timing summary (e.g. slowest turn from existing metadata). Reuse metadata already collected by adapters; distinguish missing from zero and estimated cost from actual billing. Record primary, fallback and existing repair paths consistently; ensure failure results are recorded even when there is no usable structured output. Time individual execution rather than infer overlapping batch durations from log completion timestamps. Avoid changing persistent review schema, consumer contract or required diagnostics for a verdict.
3. **Safe failure reporting.** Use allowlisted codes/categories and bounded sanitized diagnostics for schema/host rejection (enough to distinguish missing required field, forbidden legacy field, invalid type, truncation, invalid assignment, etc.). Never log raw model output, prompt, tool response, provider error body, secrets, headers or arbitrary PR-controlled text; use fixed safe summaries where raw error text cannot be guaranteed safe. Tests must prove sensitive/untrusted content is not emitted. Distinguish explicit scope/PR/workflow cancellation from actual provider timeout; distinguish exploration wall-time cutoff from hard request deadline and valid-but-discarded outcomes in execution logs. Do not mislabel cancellation as timeout in existing public warnings. Keep schema-v3 warning compatibility (no new required warning codes or consumer changes). Do not change cancellation/abort/fallback semantics.
4. **Document comparison protocol** for the next 20–30 ordinary completed reviews after merge. Compare usable-result and malformed rates, fallback rate, single-batch review-step durations, per-execution latency/usage/cost with denominators, sample selection, configuration and missing data. No guarantee of improvement; no live experiment or additional model request for this task.

## Acceptance

- Deterministic mocked provider requests and real finishReviewText/host validation demonstrate the old contradictory example fails and valid v3 output works on voluntary/forced finalization, including complete:false and assigned prior verdicts with refs. Check no active instruction asks for retired output keys; keep malformed, truncated, incomplete, cancellation, assignment, budget, repair floor and fallback regression coverage.
- Tests on the actual review execution path assert emitted diagnostics for success, adapter malformed, host rejection, repair, fallback, unavailable/timeout/wall-time/cancellation, missing usage and safe bounded log content. Confirm no extra model executions and unchanged configured limits/provider order, review verdicts, schema and consumer compatibility. Do not run paid providers.
- Exact HEAD npm test and npm run test:compat, deterministic CI, independent targeted review as appropriate, report code delta and limits. Keep Draft for owner acceptance; do not auto-Ready, merge, deploy or alter production variables/installed Deliver.

## Explicitly deferred

Changing primary/fallback order, accepting wall-time results or cutting exploration earlier, reasoning effort and limits tuning, any paid replay/comparison, GitHub API 5xx retries (SpinLab #302), and further workflow optimizations. Use results of ordinary reviews to decide later.

## Comparison protocol (after merge)

Sample: the next 20–30 completed review runs after this change is on `main`, taken in order, none skipped. Collect as in the [#162 report](https://github.com/Jiaze-Li/pr-bot/blob/84f23bb8c1bb5a779c5ff773c8b55b9fab89dcaf/docs/provider-performance-study-report.md#reproducing), reading `outcome`, `rejection_codes`, `duration_ms`, tokens and cost from `lite_execution` instead of inferring them. Record the control SHA and effective configuration per run; report runs from a different configuration separately.

Denominators: DeepSeek `review`-phase executions, excluding `outcome: cancelled`; fallback rate per completed run.

| Measure | Baseline | Note |
|---|---|---|
| DeepSeek malformed (`error_kind: malformed`) | 15/118 | Primary measure. 12 of the 15 were inferred. |
| DeepSeek usable | 96/118 (single-batch 6/12) | |
| Runs using fallback | single-batch 5/11, multi-batch 10/19 | |
| Single-batch review-step median | 223 s without fallback (n=6), 555 s with (n=5) | Not expected to move much: 5 of the 6 single-batch failures were wall time, which this change does not address. |

Also report per-execution latency, tokens and nominal cost with the number of lines missing each. Nominal cost is an estimate from configured prices, not billing. The window is small and not randomised: a difference is an observation, not proof of cause. If malformed output stays common, `rejection_codes` says which rule failed.

Not covered: a workflow cancelled by GitHub kills the process, so its running executions log nothing.

Read `repair`-phase rejections separately: the host repair request does not carry the assigned refs or paths (unchanged here), so it often cannot succeed and says little about the instruction fix. The adapter-internal format repair also still targets the retired length limits and `coverage` fields. Both are follow-ups.
