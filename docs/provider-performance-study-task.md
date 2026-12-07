# Provider execution performance and output reliability — read-only study

Baseline: PRBot main `b839cd2db5ba1719ce6f36e5518e0e296bb53498` after #161; Delivery #50 merged at `46581fdeb511ce2d77f6191103e3419cea47e8dd`. This is the next agreed task. Do not implement a provider change before the owner chooses a route.

## Motivation and known observations

Small, single-batch PRs have repeatedly taken 8–10 minutes despite implementation taking less time. Actual runs:
- [PRBot #159 / 47740586435](https://github.com/Jiaze-Li/pr-bot/actions/runs/47740586435): 514s total, DeepSeek 13/14 turns, malformed output, Gemini fallback succeeded.
- [PRBot #160 / 47752878112](https://github.com/Jiaze-Li/pr-bot/actions/runs/47752878112): 546s total, DeepSeek timeout, Gemini fallback succeeded.
- [Delivery #50 / 47759759435](https://github.com/Jiaze-Li/pr-bot/actions/runs/47759759435): 587s total, one batch, DeepSeek timeout, Gemini fallback succeeded.
- [SpinLab #302 / 47753899999](https://github.com/Jiaze-Li/pr-bot/actions/runs/47753899999): DeepSeek wall_time, then PATCH comment HTTP 502 aborted the workflow before fallback. Distinguish provider failure from GitHub publication failure. API retry is a separate later task.
- Include successful fast DeepSeek executions, not just these selected failures. These examples are a hypothesis generator, not proof that Gemini is superior.

## Investigation

1. Inspect actual provider adapters, selection/fallback settings, turn/call/time limits, provider transport, model names and reasoning configuration in current source and corresponding historical workflow revision. Record effective nonsecret config only; distinguish host timeout, upstream errors, output schema/normalization/repair failure, turn exhaustion, and genuine successful conclusions. Do not read or print credentials.
2. Collect a bounded census of ordinary review executions since Lite/V2 logging was enabled (target recent 15–30 runs across SpinLab, pr-bot and agent-delivery, including successful and failed reviews; extend only if cheap). If APIs or retention limit this, report exact inspected window and selection method. Use GitHub Actions logs, status history, bot records; preserve links/run IDs, batch/attempt/phase, provider, primary/fallback, turns/calls, stop reason, usable result, elapsed time and available token/cost data. Separate queue/setup, model execution, repair and publishing time where timestamps permit. Never infer individual batch duration from adjacent completion timestamps during parallel execution; mark unknown fields unavailable. Separate historical engine/config changes.
3. Quantify distributions (count, median, p90/range where meaningful), primary usable-result rate, timeout/malformed/repair/fallback rates, one-batch wall-clock impact and multi-batch critical path if measurable. Compare primary and fallback separately, and matched same-batch observations where possible. A fallback follows a selected failed primary and can use different models/prompts/tools/config; it is not a controlled randomized comparison. Do not claim quality, savings, token cost or per-turn causes that logs cannot establish.
4. Determine what explains the observed latency (model/transport, reasoning, tool reads, repeated turns, malformed final output, repair, budget, timeout, or unknown). Inspect whether existing limits/logging correspond to actual observed behavior. Identify only the minimum missing diagnostics necessary for a decision, if evidence insufficient. No instrumentation implementation here.
5. Recommend a small set of decision options with tradeoffs: keep current order, change primary/fallback, alter reasoning/turn/time configuration, or run a small controlled comparison if evidence is insufficient. Prioritize usable risk-oriented review results and cost/time jointly, not speed alone. Explain quality limitations and how to validate any later change on ordinary live tasks or explicitly approved bounded experiment. Preserve fallback and safety. Do not choose or apply a provider strategy on behalf of owner.

## Deliverable

One concise durable research report in docs/ (with a compact auditable run/attempt table or companion CSV only if useful). Include reproducible collection steps, sample exclusions/missing fields, quantitative summary, what is established versus hypothesis, and a recommended next decision. Avoid copying raw sensitive logs or sprawling research infrastructure. No production code, prompts, workflows, dependency, model, budget, variable, installation, or API retry changes. No paid/live model calls, replay benchmark or additional agents unless separately authorized. Use existing offline verification if relevant and report what was actually run. Keep Draft for human acceptance; no auto-Ready, merge, deployment or config changes.

## Pending follow-up

GitHub API transient failure handling: bounded retries for safe operations, especially the #302 HTTP 502 comment publication failure. Do not implement in this study. Delivery #50 real early-return timing also remains unmeasured; observe future ordinary multi-batch reviews rather than add a test campaign.
