# Review quality pilot: results

> **Archive note:** This is a frozen historical report. Its raw/derived evidence paths and historical replay instructions refer to the [complete experiment snapshot at `c641b69`](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality), not the lean checkout. See [CLOSURE.md](CLOSURE.md) for archive and replay instructions. No additional model calls are authorized.

One manual dispatch, run [46586354778](https://github.com/Jiaze-Li/pr-bot/actions/runs/46586354778), harness commit `044f0d8` + `Fetch the pinned historical case from the public fork`. Baseline pr-bot `112dc59`. Case: Transport-all `6806f07..702e242` (refactor PRs #5-#8), 6 frozen batches, 24 executions (6 per arm), no fallback, no retry. Raw per-execution outputs, prompts, reads and usage are in `results/arm-*/`; frozen answer key in `ground-truth.json` (committed before any run); light adjudication in `results/adjudication.json`.

## Headline

**No arm found any of the 10 frozen, verified defects (recall 0/10 for A, B, C and D).** Across all 24 executions the models reported only 3 findings in total. This pilot therefore cannot rank the models or show a prompt effect; it shows that on this case the production review method missed everything it was graded on, with either model.

| Arm | Model / prompt | Executions ok | Files credited | Findings | Recall (of 10) | Precision |
| --- | --- | --- | --- | --- | --- | --- |
| A | DeepSeek V4.1 Flash / production | 5/6 (B5: upstream 503) | 17/22 | 2 (1 minor valid, 1 false P1) | 0/10 | 1 of 2 adjudicated |
| B | Claude Sonnet 5.5 / production | 6/6 | 21/22 (B2 panel.py not covered) | 0 | 0/10 | n/a |
| C | DeepSeek V4.1 Flash / revised | 4/6 (B4 malformed JSON, B6 upstream 503) | 17/22 | 1 (uncertain) | 0/10 | 0 of 0 adjudicated, 1 uncertain |
| D | Claude Sonnet 5.5 / revised | 6/6 | 21/22 (B2 not covered) | 0 | 0/10 | n/a |

## Cost, time, effort (nominal, not bills)

| Arm | Wall time | Turns | Tokens in/out | Nominal cost | Notes |
| --- | --- | --- | --- | --- | --- |
| A | 1180 s | 78 (13 each, always the maximum) | 3.90M / 69k | $0.33 (configured per-Mtok prices) | effort `high` |
| B | 67 s | 26 | 32 (cached) / 7.6k | $0.90 (SDK estimate; subscription quota, not a bill) | effort `medium`, 2-7 turns per batch |
| C | 1343 s | 78 | 4.36M / 70k | $0.37 | 2 failed executions still consumed allocation |
| D | 71 s | 27 | 26 (cached) / 8.8k | $0.88 | |

Claude finished each batch in 2-7 turns and about 10 s; DeepSeek used all 13 exploration turns every time (3-4.5 min). Claude's tool-call count is not reported by the SDK.

## The three reported findings

1. A/B2, P1, "scan start rejects every mode unless backend is QDInstrument": **false positive.** The old code also built `nested` with an always-present `angle` key and ran the same check; behavior is unchanged.
2. A/B4, P3, leftover non-PPMS constants and dead state in the Zurich controller: **valid but minor**; PR #6 asked for exactly this audit. Not in the frozen denominator.
3. C/B3, P2, queued macro scan may count as not running: hedged, no demonstrated trigger: **uncertain**.

## Answers to the five questions

1. **Does Sonnet detect more verified defects than DeepSeek under the production prompt?** No: 0 vs 0 of 10. Sonnet reported nothing at all (also nothing false); DeepSeek reported one false P1 and one minor valid item. With one pass and these counts there is no basis for a difference.
2. **Does the revised prompt improve DeepSeek without adding noise?** No improvement in recall (0 vs 0). Noise did not increase (1 uncertain finding vs 2 in A), but two of C's six executions failed for provider/format reasons, so the comparison is not clean.
3. **Is revised-prompt DeepSeek a useful quality/cost/time trade-off versus Sonnet?** Not on this evidence. It was about 18x slower in wall time and about 0.4x the nominal cost, with the same zero recall and a higher failure rate (2/6 vs 0/6).
4. **Misses: reasoning limits vs prompt, context or coverage?** Evidence: for Sonnet, the one oversized batch (panel.py, 213 KB diff, holding 4 of the 10 defects) was not covered because read output exceeded the tool limit and the per-execution budget ran out (coverage/availability limit, not judgment). For the other batches Sonnet reported a complete, clean review after 2-7 turns (it read the diffs but did not trace callers or compare old and new behavior; this is consistent with shallow effort/reasoning, but the pilot did not test that). DeepSeek credited panel.py as covered yet found none of its four defects, and reported its one P1 there incorrectly. Hypotheses, not shown here: the production prompt's strong "do not report without a demonstrated trigger" standard suppresses reports on subtle regressions; `medium` effort is too low for behavior-preservation checks.
5. **Enough evidence to change the shared production prompt or model?** No. Neither the model nor the revised prompt differed measurably. The smallest justified next experiment is not another run of this one: first make the case answerable (smaller panel.py batches or a better way to deliver large diffs, which is a coverage problem independent of the model), then rerun with Sonnet at higher effort versus `medium` to test whether depth, not model or prompt wording, is the limiting factor.

## Limits

- One historical case, one repository, one pass per cell, 24 executions: not a statistical result and no general model ranking.
- Requirements text is PR #6's body (the production prompt keeps its first 8000 characters); the diff spans PRs #5-#8.
- Provider settings are not matched: DeepSeek `high` vs Claude `medium` effort, and different cost-cap mechanisms.
- Adjudication was light and not blind (the user waived strict blinding); with 3 reported findings this does not change any conclusion.
- Unsampled: `runner.py`, `dialogs.py`, `app_shell.py` and most tests; SEC-03 lives only there.
- Three DeepSeek executions failed (two upstream HTTP 503 from the gateway, one schema-invalid JSON) and consumed their allocation; no retries by design.
- Nothing was run on instruments, and no comment or status was posted to any historical PR.

## Correction after the follow-up investigation

Question 4 above attributes the Sonnet B2 non-coverage to "the per-execution budget ran out". The follow-up (`FOLLOWUP.md`) shows that was the models' own explanation and is not supported: those executions used about 10% of the cost cap and 4 to 5 of 14 turns. The binding cause was that oversized tool results were offloaded to files the model could not open. The headline result (0 of 10 for every arm) is unchanged.
