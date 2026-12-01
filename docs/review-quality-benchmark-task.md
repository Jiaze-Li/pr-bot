# Task: PR review quality benchmark

## Goal

Run a real, reproducible pilot benchmark to determine how much PR review quality depends on the model versus the review instructions. Own the experiment design, implementation, execution, result collection and analysis end to end. Do not require the user to switch production model settings, edit parameters, or repeatedly trigger tests.

This is an isolated experiment, not a production PR Bot redesign. Keep this PR Draft pending user acceptance of the results.

## 1. Historical case and ground truth

Start with the real Transport-PPMS refactor review:

- Report: https://github.com/nbb2026/Transport-all/pull/8#issuecomment-7299497866
- Historical reference: `nbb2026/Transport-all` at `6806f07`
- Refactored result: `702e242`
- Development history: `Jiaze-Li/Transport-all` PRs #5, #6, #7 and #8.

Independently inspect the historical source, diffs and requirements to validate the report's findings. Resolve short SHAs to exact full SHAs and record provenance. Identify which defects were introduced by which change; distinguish demonstrated defects, explicitly authorized behavior changes, potential risks, pre-existing defects, and unverified claims. Do not assume the report is a perfect answer key.

Freeze the ground truth and selected review scope before running models. For each confirmed defect record a stable ID, root cause, relevant old/new code evidence, trigger, consequence, severity, and its assigned review scope. Only defects that can reasonably be identified from the supplied static-review evidence are eligible for the primary recall denominator. Retain evidence for scoring novel findings separately.

## 2. Controlled 2 x 2 experiment

| Group | Model | Review prompt |
| --- | --- | --- |
| A | DeepSeek V4.1 Flash (OpenCode Go) | Current production prompt |
| B | Claude Sonnet (existing Claude provider) | Current production prompt |
| C | DeepSeek V4.1 Flash (OpenCode Go) | Revised prompt |
| D | Claude Sonnet (existing Claude provider) | Revised prompt |

Pin the exact pr-bot baseline commit, record actual provider/model identifiers and effective reasoning settings. Use the existing OpenCode Go endpoint and credential routing for DeepSeek, and the existing Claude provider for Sonnet. Do not change production repository variables, secrets or provider selection. No fallback in any experimental arm.

The revised prompt must improve these generic review principles, using a concise integration into existing instructions rather than adding another review mode:

- **Behavior preservation:** detect unintended changes in observable behavior during refactoring, including defaults, ordering, guards, state transitions, error handling and external side effects.
- **Test integrity:** assess whether modified, removed or replaced tests still detect the failures they were meant to prevent; flag meaningful coverage regressions, vacuous assertions and mocking away the behavior being tested.
- **End-to-end reasoning:** trace actual callers, callees, relevant state, data contracts and downstream effects when needed to establish or disprove a concrete failure.

Do not encode the answer key, case-specific hints, instrument command names or known file/symbol names into the revised prompt. Preserve existing evidence and severity standards; do not increase review noise merely by asking for more findings.

Use identical historical code snapshots, diffs, contemporaneous PR requirements, assigned batches, read-only tools, and comparable review/tool/context limits across the four arms. Freeze the same selected workloads before running any arm. Record unavoidable provider-specific differences in budgets or reasoning settings; do not claim they have been controlled if they have not. Prefer actual historical PR scopes and original requirements to an artificial post-hoc task tailored to the known bugs.

Blind the model: no access to the later review report, ground truth, historical bot findings identifying the answer, later fix code, or other arms' outputs. Materialize only the pinned historical context; keep evaluator data outside the model-visible snapshot and tools. Use independent sessions. Do not leak labels or answers in file names or metadata.

## 3. Pilot scope and cost

Prioritize a practical, low-cost pilot with enough variation to inform a decision. If the complete historical refactor exceeds the budget, preselect identical representative batches containing production logic, cross-file moves, changed tests, and clean or normal changes. Record inclusion criteria and exclusions. Include clean cases to assess false positives. A targeted Transport-only pilot is not evidence of cross-repository generalizability; treat that as a limitation and recommend further cases only if warranted.

Maximum initial spend: six model executions per arm, 24 total, with the existing per-execution time/tool/cost bounds. An execution failure consumes its allocation. No unbounded retries, paid fallback, automatic budget expansion or automatic second experiment. Do not increase spending beyond the pilot without user approval. Use deterministic planning/scoring where possible and distinguish the review sample from the full PR. Do not label a partially covered historical PR as READY.

## 4. Implementation constraints

- Reuse the real provider implementations, `buildPrompt`, diff batching, read-only tool gateway and result parsing/validation, rather than a synthetic chat interface that measures something different.
- Use an isolated evaluation script and a single manual workflow dispatch (prefer the existing manual test workflow if suitable). Pass the experimental model/prompt selections per arm inside the benchmark; no global configuration switches and no user parameter changes. The agent should trigger it and collect the results.
- No automatic live-model evaluation on PR, push or ordinary deterministic tests. Guard all live calls behind explicit opt-in.
- No production changes to the state machine, result schema, provider routing policy, review workflow, budgets or coverage gate. The revised prompt is an experimental variant only; do not deploy it.
- No publication of comments/statuses to historical PRs, no production bot triggers, no merge or release. Do not execute untrusted target code. Keep repository contents/credentials isolated as in production; never expose secrets or raw sensitive logs to reviewers or artifacts.
- No real PPMS or instrument access. No formal local Transport-all tests. Ground-truth verification is static unless a safe, separately authorized remote verification is necessary; report limits.
- Keep implementation minimal; this is not authorization for a new permanent evaluation service, registry, or plugin architecture.

## 5. Evaluation and outputs

For each arm report:

- Recall: matched, verified, in-scope defects divided by the frozen eligible ground-truth count. Report the denominator and identify any missing coverage or execution failures; do not quietly remove missed defects after seeing results.
- Precision: independently validated actionable findings divided by adjudicated reported findings. Report uncertain findings separately and explain denominator choices. Deduplicate by root cause.
- Important P0/P1/P2 defect detection, with per-defect evidence and exact severity disagreements.
- Novel verified defects, false positives, inconclusive findings and reasons.
- Coverage (assigned/reviewed/unreviewed paths and read evidence), execution attempts, failures, token usage, wall time and available cost/quota information. Distinguish nominal price estimates from subscription billing and actual quota accounting.
- Compare a matched sample across all arms; show partial coverage and avoid confounding capacity failures with model intelligence.

Provide a per-defect detection matrix (A/B/C/D), raw structured review outputs, frozen manifest/ground truth, reproducible experiment scripts, a concise results report, and GitHub Actions/artifact links. Adjudicate by root cause and evidence, preferably with arm/model identities hidden; do not match merely by textual similarity. Do not share secret values or answer-key files with review sessions.

Answer these questions explicitly:

1. Does Sonnet detect meaningfully more verified defects than DeepSeek under the same production prompt?
2. Does the revised prompt improve DeepSeek's defect detection without materially increasing low-value findings?
3. Does revised-prompt DeepSeek offer a useful quality/cost/time trade-off relative to Sonnet?
4. Which observed misses are consistent with reasoning limitations versus prompt, context, or coverage/availability limitations? Distinguish evidence from hypotheses.
5. Is there enough evidence to recommend changing the shared production prompt or model? If not, identify the smallest justified next experiment.

Compare A vs B, A vs C, B vs D, and C vs D; note potential interactions. This is a small pilot, not a statistically definitive ranking. Do not infer a general model capability ranking from one case.

## 6. Acceptance

- Actually execute the pilot and collect real results; a design proposal alone is not completion.
- Agent handles setup, one dispatch, collection and reporting, without asking the user to repeatedly edit provider variables or start individual arms.
- If credentials, quota, access or execution fail, preserve completed results, show which arms are blocked, and give the exact blocker. Do not fabricate results, silently substitute providers, or retry beyond the cap.
- Preserve ordinary deterministic pr-bot tests and run applicable `npm test` / `npm run test:compat` checks for any new evaluation code. Record exact candidate HEAD and evidence. Do not run paid model calls as part of these normal tests.
- Do not deploy a prompt change or merge this PR based on the pilot without user approval.

This initial commit is the task brief only. The assigned developer is responsible for the experimental implementation and execution.
