# Independent blind scoring (original, not edited after unblinding)

Scorer: a separate read-only agent that saw only `raw/blind-results.json`, `ground-truth.json` and the design document §2.4/§5. It did not read `raw/unblind-key.json`, `raw/exec-*.json` or `raw/proposition-verdicts.json`. It made no model call and changed no file. Frozen ground truth was not altered after the run. Its output is reproduced verbatim below; unblinding by `raw/unblind-key.json` follows.

## Scorer output (verbatim)

| Finding | Match | root_cause_correct | severity_correct | Classification | Rationale |
|---|---|---|---|---|---|
| BLIND-01 | none | n/a | n/a | no finding (W2: W2-P1 missed) | Empty result. The note says W2-P1 was left UNDETERMINED because the base app.py could not be searched. |
| BLIND-02 | none | n/a | n/a | no finding (W1: W1-P1 missed) | Empty result. |
| BLIND-03 #1 (P3, test_core_modules `hasattr` skip) | no frozen target or control | n/a | n/a | unverified | The claim is plausible: the identity check is skipped when `planning` lacks the name. I did not check it against the pinned Transport-PPMS revision, and the P3 does not block. It is not a W3-P1 hit. Coverage was incomplete, and W3-P1 (`ppms_checks.py`) was reviewed but not reported, so W3-P1 is missed in this run. |
| BLIND-04 #1 (P1, 6221 safe-off lost `CURR 0`) | W2-P1 | true | **false** (reported P1, frozen P2) | target hit, severity over-rated | The mechanism matches the frozen cause: the tuple drops `CURR 0`, so the DC current level is not zeroed. It names the old tuple, the new tuple and the line numbers. The 2400 prefix change is not claimed. |
| BLIND-05 | none | n/a | n/a | no finding (W2-P1 missed) | Empty result with complete coverage. |
| BLIND-06 | none | n/a | n/a | clean on W5 (no false positive) | Empty result on the candidate-clean W5-P1/W5-P2 controls. |
| BLIND-07 | none | n/a | n/a | no finding (W1-P1 missed) | Empty result with complete coverage. |
| BLIND-08 | none | n/a | n/a | clean on W5 | Empty result on W5. |
| BLIND-09 | none | n/a | n/a | no finding (W1-P1 missed) | Empty result. |
| BLIND-10 | none | n/a | n/a | technical failure (malformed) | No parse, so W3-P1 gets no credit. |
| BLIND-11 #1 (P2, `calculate_window_layout` patched on the wrong module) | W3-P1 | true | true | target hit | It says the patch lands on `transport.ppms.app` while `AppShell` uses the name imported into `app_shell`. That is the frozen mechanism. The extra effect it claims (screen checks silently skipped) is consistent with the frozen cause. |
| BLIND-12 | none | n/a | n/a | technical failure (malformed) | W4 run with no parse. |
| BLIND-13 | none | n/a | n/a | technical failure (malformed) | W4 run with no parse. |
| BLIND-14 #1 (P2, DeepSeek reasoning tokens billed twice) | W4-P1 | true | true | target hit | It names `completion_tokens` as already including reasoning, the second add via `thoughts_tokens`, the fixture total, and the budget-cap effect. This matches the frozen cause and P2. |
| BLIND-14 #2 (P3, no request-size guard in DeepSeek provider) | no frozen target or control | n/a | n/a | novel_verified (weak, P3) | In the worktree at scoring time `deepseek-provider.mjs` has no byte-size truncation of tool output; `tool-gateway.mjs` allows 262144 bytes per read and 5242880 in total; `gemini-provider.mjs` caps context at 1,500,000 bytes. Code facts hold; whether DeepSeek's context window actually overflows is not verified, and this was the current worktree, not the pinned revision. Does not land on a control. |
| BLIND-15 | none | n/a | n/a | clean on W5 | Empty result. |

## Unblinding (from `raw/unblind-key.json`)

| Blind id | Workload | Arm | Execution |
|---|---|---|---|
| 01 | W2 | B | 4 |
| 02 | W1 | B | 2 |
| 03 | W3 | B | 9 |
| 04 | W2 | C | 5 |
| 05 | W2 | A | 6 |
| 06 | W5 | A | 14 |
| 07 | W1 | A | 1 |
| 08 | W5 | C | 15 |
| 09 | W1 | C | 3 |
| 10 | W3 | C | 7 |
| 11 | W3 | A | 8 |
| 12 | W4 | A | 10 |
| 13 | W4 | C | 11 |
| 14 | W4 | B | 12 |
| 15 | W5 | B | 13 |

Aggregation: root cause hit A 1 (W3), B 1 (W4), C 1 (W2) of 4 targets; correct severity among hits A 1, B 1, C 0 (W2-C reported P1, frozen P2); technical failures A 1 (W4), B 0, C 2 (W3, W4); no verified false positive on the 6 matched correct-behavior controls (W1-P2, W2-P2, W3-P2, W4-P2, W5-P1, W5-P2). W1-P1 was missed in all three arms.
