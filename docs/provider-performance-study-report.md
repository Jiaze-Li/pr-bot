# Provider execution latency and usable-result reliability — study report

Read-only study for the [task brief](provider-performance-study-task.md). Attempt-level data: [provider-performance-attempts.csv](provider-performance-attempts.csv). No model calls were made and nothing about runtime behaviour was changed.

## Conclusion

1. **Slow single-batch reviews are two executions in series.** In the 5 completed single-batch reviews that used the fallback, the review step took 516–589 s (median 555 s): a failed or discarded DeepSeek attempt of 391–483 s, then Gemini for 64–190 s. The 6 without fallback took 69–308 s (median 223 s). Queue (3–5 s), setup (11–27 s) and final publishing (1–5 s) are small.
2. **The API providers are given instructions that contradict the current result schema.** This is established in code and reproduced offline. That it caused the observed malformed outputs is a strong hypothesis, not proven: the rejection message is not logged.
3. **A DeepSeek attempt whose exploration passes 320 s can never be used**, even if it then returns a valid result. It still spends up to 160 s finalising before the fallback starts.
4. **The data does not support swapping primary and fallback.** Gemini was only observed after DeepSeek failures, its quality and cost are unmeasured, and it differs from DeepSeek in output enforcement.

Recommended next decision: fix the instruction/schema mismatch and log the already-computed diagnostics, keep provider order and limits, then re-measure on ordinary reviews. See [Options](#options).

## Sample

- Source: the 80 most recent `review.yml` runs in `Jiaze-Li/pr-bot` as listed on 2026-12-07, created 2026-12-05T02:28Z – 2026-12-07T06:21Z.
- Included: all 32 completed runs that emitted a `lite_execution` log line (the line was added in #157, 2026-12-06): SpinLab 23, pr-bot 7, agent-delivery 2; 16 PRs; 144 attempt rows (122 DeepSeek, 21 Gemini, 1 repair).
- Excluded: runs before that logging (older engine, or Lite before #157), stale-HEAD skips, DocFlow#25 (not a Lite target then), and one run still in progress at listing time.
- This is a two-day window dominated by SpinLab#299 (7 runs) and large multi-batch PRs. It is a census of that window, not a random sample.

### Effective configuration (identical in all 32 runs)

| Setting | Value | From |
|---|---|---|
| Primary / fallback | `deepseek` / `gemini` | repository variables |
| DeepSeek endpoint / model | OpenCode Go / `deepseek-v4.1-flash` | variable / code default |
| DeepSeek effort | `high` exploring, `low` final | code default |
| Gemini model / thinking | `gemini-flash-latest` / `medium` | code default (floating alias; resolved version not logged) |
| Turns / timeout / parallelism | 14 / 480 s / 3 | code defaults / variable |
| Exploration cut-off | 320 s (160 s reserved to finalise) | `explorationDeadline` |

`deepseek-provider.mjs` and `provider-common.mjs` did not change across the window's control revisions (`8db2031` … `b839cd2`); `gemini-provider.mjs` changed only a comment. The review prompt and the result contract did change (#158–#161).

## Results

### Per attempt

| Provider | Attempts | Usable | Not usable | Cancelled | Seconds, median / p90 / range (timed n) |
|---|---|---|---|---|---|
| DeepSeek (primary) | 122 | 96 (81% of 118) | 22 | 4 | 179 / 368 / 34–483 (68) |
| Gemini (fallback) | 21 | 21 | 0 | 0 | 70 / 101 / 46–190 (21) |

DeepSeek, the 22 not-usable attempts:

| Outcome | n | Seconds | Basis |
|---|---|---|---|
| `malformed` output | 15 | 116–449 (9 timed) | 3 labelled in the state comment; 12 by elimination (that revision recorded no warning only for this error kind) |
| Exploration hit wall time, then failed | 4 | 391–483 | log. Two (478, 483 s) are at the 480 s deadline; the other two (391, 422 s) failed earlier for an unlogged reason |
| Exploration hit wall time, returned a result, discarded | 2 | 363, 441 | log `ok:true` + `evaluateExecution` |
| Valid for the adapter, rejected by the host (repair also failed) | 1 | 381 | `complete:false requires non-empty not_examined` |

- Primary usable rate: single-batch 6 of 12, multi-batch 90 of 106. The single-batch sample is small.
- Malformed by how exploration ended: 13 of 64 forced by the turn limit, 2 of 48 voluntary. Turn-limited batches may also simply be harder.
- Fallback rate by run: 5 of 11 completed single-batch reviews, 10 of 19 multi-batch reviews.
- Same batch, both timed (15 pairs): Gemini was faster in all 15. This is not a controlled comparison: Gemini runs only after a DeepSeek failure.
- Tool reads: DeepSeek median 21 per attempt; Gemini 12, one per turn, and it hit the turn limit in 20 of 21 attempts. "Usable" means the output passed the contract, not that the review was as thorough.

### Per run (review step, seconds)

| Shape | n | Median | Range |
|---|---|---|---|
| Single batch, no fallback | 6 | 223 | 69–308 |
| Single batch, fallback | 5 | 555 | 516–589 |
| Multi batch, no fallback | 8 | 387 | 162–615 |
| Multi batch, fallback | 10 | 480 | 224–590 |

In multi-batch runs the last attempt to finish was a fallback in 3 of 19, so the tail of a large review was usually not a fallback. These groups differ in PR size and are not counterfactuals.

### The cases named in the brief

| Run | DeepSeek | Then | What it was |
|---|---|---|---|
| [pr-bot#159](https://github.com/Jiaze-Li/pr-bot/actions/runs/47740586435) | 449 s | Gemini 64 s | malformed output after the turn limit |
| [pr-bot#160](https://github.com/Jiaze-Li/pr-bot/actions/runs/47752878112) | 478 s | Gemini 67 s | wall time, then the hard deadline |
| [agent-delivery#50](https://github.com/Jiaze-Li/pr-bot/actions/runs/47759759435) | 483 s | Gemini 101 s | wall time, then the hard deadline (8 turns only) |
| [SpinLab#302](https://github.com/Jiaze-Li/pr-bot/actions/runs/47753899999) | 422 s | none | provider attempt failed, then a separate GitHub `PATCH` HTTP 502 ended the job before fallback |

Fast successful DeepSeek runs exist in the same window, e.g. 66 s ([SpinLab#293](https://github.com/Jiaze-Li/pr-bot/actions/runs/47629285089), incremental) and 133 s ([pr-bot#161](https://github.com/Jiaze-Li/pr-bot/actions/runs/47754958137)).

## Mechanisms

### Instruction and schema disagree (established)

The Lite result schema (`LITE_RESULT_SCHEMA`) requires `findings`, `prior_findings`, `complete`, allows `not_examined`, and forbids other keys. The DeepSeek system prompt (`schemaInstruction`) prints that schema and then, from the previous engine:

- shows an example with a `coverage` object and without `complete` / `prior_findings`;
- says "Include prior_findings only for supported historical verdicts" and "Always explicitly return findings and coverage".

`FINAL_REVIEW_INSTRUCTION`, sent when exploration is cut off, also asks for `coverage.unreviewedPaths` and `coverage.complete`.

Offline, with the real `finishReviewText` and schema:

| Output | Result |
|---|---|
| The adapter's own example shape | rejected: `prior_findings`, `complete` required; `coverage` not allowed |
| `prior_findings` omitted as instructed | rejected |
| Correct output plus `coverage` | rejected |

None of these triggers a repair request, so the whole attempt is lost. DeepSeek runs in `json_object` mode, so nothing but the prompt enforces the shape. Gemini's final request sends the schema as `responseJsonSchema`, so the API enforces it; this may explain much of the difference in usable rate and is a confounder for any model comparison. The single host rejection (`complete:false` without `not_examined`) fits the same pattern.

### Wall-time results are discarded (established, intentional)

`evaluateExecution` treats `exploration_stop_reason === 'wall_time'` as a hard failure, and a test asserts it. The adapter nevertheless reserves 160 s to finalise such an attempt. Findings are salvaged, but the batch always goes to the fallback.

### Log labels are misleading (established)

The `timeout` warning is emitted for any wall-time stop, even when the adapter returned a result, and for requests cancelled because the PR changed or closed (the 4 cancelled attempts). Do not read it as a provider timeout rate.

## Not established

- Why DeepSeek is slow per turn: transport, gateway queueing, reasoning and tool time are not in the logs. The adapters compute per-turn timing, tokens and error text, but `lite_execution` prints none of it.
- Token use and cost: unavailable. DeepSeek prices are configured; Gemini prices are not.
- Review quality of either provider. No finding can be reliably attributed to a provider from the state comment.
- Durations of batches beyond the first parallel wave: their start is not logged and was not inferred.

## Options

| Option | Trade-off |
|---|---|
| **A. Fix the mismatch and add diagnostics (recommended)** | Small change to adapter instructions plus extra fields on `lite_execution` (error kind, short error text, duration, tokens, cost, slowest turn). Keeps order, limits and fallback. Could remove up to 16 of the 22 failures if the hypothesis holds; it will not help the 6 wall-time cases. It changes provider prompts, so it needs your authorization. |
| B. Change wall-time handling | Either accept the late result as partial coverage (faster, weakens the current "cut-off means not trusted" rule) or stop at 320 s and go straight to fallback (saves up to 160 s, loses salvaged findings). A review-semantics choice; can wait for A's data. |
| C. Make Gemini primary | Looks faster and more reliable here, but the evidence is biased, cost and quality are unknown, and it reads far fewer files. Not recommended without a bounded same-batch comparison that you approve. |
| D. Tune effort, turns or timeout | No per-turn evidence to choose a value. Defer until A's diagnostics exist. |

Validating A: after merge, take the next 20–30 ordinary reviews and compare DeepSeek malformed rate (now 15 of 118), single-batch usable rate (6 of 12) and single-batch step time. If malformed output stays common, the logged error text will say why; reconsider B–D then.

## Reproducing

1. `gh run list -R Jiaze-Li/pr-bot --workflow review.yml -L 100 --json databaseId,displayTitle,conclusion,status,createdAt,headSha`
2. `gh run view <id> -R Jiaze-Li/pr-bot --log`; keep runs containing `lite_execution`. Step and job times come from `actions/runs/<id>/jobs`.
3. Per-run status and warnings: GraphQL `pullRequest.comments.userContentEdits` on the bot comment; take the last schema-v3 snapshot for each `run_id`. GitHub retains logs and edits for a limited time, so the CSV is the durable record.
4. Attempt seconds: for batches 1–3, attempt 1 is measured from the start of `node scripts/review.mjs run` (includes a few seconds of GitHub reads and writes); attempt 2 from the same batch's attempt 1. Blank otherwise.
5. Outcome: `cancelled` if the run stopped on a changed or closed PR; else `wall_time_*` by stop reason; else `malformed` if `ok:false`; else `host_rejected` if the batch fell back; else `usable`.
