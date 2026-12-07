# Execution reliability closeout: ineffective host repair and transient GitHub failures

Baseline main `1e13182564356fd3c3ab549701ff928a5d316114` (merged #167). Owner approved combining two small reliability items into one PR. Keep the experimentally selected DeepSeek strategy and all other model settings unchanged. This is not another performance research project.

## A. Eliminate ineffective host repair calls

Current `createLiteProvider.repair` in scripts/review-lite.mjs sends only the rejected JSON and rejection reason to a fresh one-turn model execution, with no tools. It does not send assigned paths, assignment refs or review evidence. In particular it cannot reliably recover missing blocker verdicts or missing valid not_examined paths. Host validation rejects these outcomes again; this is an unnecessary model call. See #163 and #166 reports. This is distinct from the adapter's in-conversation final formatting/recovery paths.

Inspect the actual host repair reasons and the information required to resolve them. Prefer removing the ineffective fresh host model repair path if its remaining value is unsubstantiated, or keeping only demonstrably recoverable cases with sufficient existing evidence. Do not create a new repair stage, add context-heavy model calls, or broaden schema repair. If retaining any host repair, explain its concrete value and prove the necessary context is available. Never invent paths, assignments, blocker closure, findings or coverage, or discard valid findings merely to pass validation. Preserve deterministic lossless normalization, adapter in-conversation formatting/recovery, existing strict validation, salvage and fallback behavior. A rejected attempt must remain rejected unless the existing contract is satisfied. Remove dead host-repair code/tests if the path is removed; retain compatibility with historical v3 warnings/records. No paid model calls.

## B. Bounded transient GitHub API retry

Confirmed incident: SpinLab #302, run [47753899999](https://github.com/Jiaze-Li/pr-bot/actions/runs/47753899999), a PATCH to the canonical bot issue comment returned HTTP 502 and aborted the workflow before Gemini fallback. Current shared-github.mjs call throws immediately on non-2xx.

Implement small, bounded retries for safe read operations and the existing canonical-comment PATCH where retry can be established safe. Start with transient 5xx (e.g. 500/502/503/504); a documented small limit (at most two extra attempts per operation), short bounded backoff and existing per-request timeout. Do not retry permanent 4xx, cancellation or stale scope; preserve external abort signals. No model re-execution to recover a failed HTTP operation.

A write returning 5xx can already have committed. On ambiguous PATCH failure, re-read the exact canonical comment: if intended body already exists, treat it as completed; if still the expected previous bot state, retry only while existing run/HEAD/requirements ownership remains valid; if changed, unverified or scope has moved, stop without overwriting. Integrate with existing publication serialization/scope guards, not a new coordination service. Preserve single-comment ownership, monotonic state and exact-HEAD status; do not blindly retry comment creation or status POSTs, create duplicate comments, overwrite a newer result or turn an exhausted retry into success. If an operation cannot be retried safely, retain explicit failure. Keep scope targeted to confirmed failure and straightforward safe reads; document deliberately unsupported ambiguous POST/network cases rather than building comprehensive distributed recovery.

## Acceptance

- Deterministic tests for host rejection -> fallback/salvage (no pointless model request), valid results unchanged, assigned blocker retention, coverage, adapter repair behavior and compatibility. If removing host repair, prove no live call remains and that old records still parse.
- Mock GitHub transport tests: transient GET/PATCH then success, PATCH applied despite error (no second write), unchanged expected prior state safely retried, changed comment/scope refused, retry exhaustion, permanent failure and cancellation, no blind POST retry. At least one actual review execution path regression reproduces the #302 transient publication failure and demonstrates continuation without rerunning the completed provider or corrupting state. No actual GitHub mutations or live provider calls for tests.
- Keep implementation simple; use existing state/transport abstractions, bounded diagnostics without sensitive content, no extra services, queue or persistence layer. Exact HEAD npm test, npm run test:compat, CI; report runtime/code delta, known limitations and any remaining genuine decisions. Keep Draft for owner acceptance; no automatic Ready, merge, deployment or repository variable changes.

## Explicitly deferred

#167 live observation (10–15 consecutive ordinary reviews), timeout/fallback redesign, new provider strategy, broader repair or result contract changes, model benchmark infrastructure. The two changes must be independently testable. Do not expand the task to unrelated cleanup.
