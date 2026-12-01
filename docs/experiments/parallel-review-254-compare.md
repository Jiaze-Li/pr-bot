### Serial vs two-slot parallel: Jiaze-Li/SpinLab#254 @ d37ab9a6
Real executions used: 16/16. Serial end-to-end 572.9s, 577.1s (mean 575.0s); parallel 350.4s, 400.4s (mean 375.4s); speedup 1.53x.

| run | slots | end-to-end | max concurrency | credited files | findings added | failed | in/out/reasoning tokens | batch start-end (s) |
|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 572.9s | 1 | 30 | 3 | 0 | 1743730/40270/30906 | 1: 0-159.3; 2: 159.3-381.4; 3: 381.4-482.9; 4: 482.9-572.9 |
| 2 | 2 | 350.4s | 2 | 33 | 4 | 0 | 1754745/40369/31663 | 2: 0-103; 1: 0-204.2; 3: 204.2-346.2; 4: 204.2-350.4 |
| 3 | 2 | 400.4s | 2 | 30 | 2 | 0 | 1800506/40556/30744 | 2: 0-166; 1: 0-180.4; 3: 166-278.5; 4: 278.5-400.4 |
| 4 | 1 | 577.1s | 1 | 31 | 2 | 0 | 1549428/33939/25025 | 1: 0-137.7; 2: 137.7-237.5; 3: 237.5-431.3; 4: 431.3-577.1 |

Source: workflow run 46642350322, pinned SpinLab #254 HEAD d37ab9a6, executor at pr-bot 05de4d0. Numbers and enums only; nothing was written to #254.

### Interpretation and acceptance evidence

This is a bounded **scheduling/performance pilot**, not a defect-detection benchmark or a completed review of SpinLab #254. The ABBA order (1, 2, 2, 1 slots), frozen HEAD/merge base, same DeepSeek V4.1 Flash via OpenCode Go configuration and high exploration effort, real executor, read-only tooling, and four actual model executions per run control the workload at the execution-count level. Fallback was disabled. All 16 actual executions succeeded, with no reported execution failures, timeouts or rate-limit failures. The experiment wrote only to the in-memory GitHub substitute; it did not modify #254's authoritative comment or commit status.

| Measure | Serial (two runs) | Two slots (two runs) | Interpretation |
|---|---:|---:|---|
| Mean end-to-end time | 575.0 s | 375.4 s | Observed ratio 1.53x; about 34.7% less time |
| Mean credited files | 30.5 | 31.5 | Comparable counts in this sample, not identical coverage sets |
| Mean input tokens | 1,646,579 | 1,777,626 | Approximately +8.0% |
| Mean output tokens | 37,105 | 40,463 | Approximately +9.1% |
| Findings added per run | 3, 2 | 4, 2 | Counts only; not a measure of detection accuracy |

The token differences are descriptive, not proof of either a cost increase or cost equivalence. This comparison artifact does not retain cache-token counts or billed charges sufficient for an exact monetary comparison. The input-token range in the two serial runs alone is 1,549,428–1,743,730.

### Missing evidence and limitations

| Required evidence | What this experiment actually establishes |
|---|---|
| Coverage | 30, 33, 30 and 31 credited files out of the 73-file scope. Each run is deliberately capped at four real executions; every run ends STOPPED, not READY. File identities and per-file overlap across runs were not retained. |
| Known-defect detection and finding identity | NOT MEASURED. No independently adjudicated defect ground truth, matched finding identities, severity breakdown or finding contents were retained by this numeric-only comparison. Recall and missed defects cannot be inferred from counts. |
| False positives and contradictions | NOT MEASURED. There is no real-output adjudication or cross-arm identity matching; precision, contradictory verdicts and actual duplicates cannot be reconstructed. Deterministic tests of merge behavior are separate from empirical review quality. |
| Additional re-review | NOT MEASURED at file level. All runs used four actual executions, with no provider execution failures. Partial credit can cause adaptive re-batching/reassignment, so the number of repeated or newly reviewed files cannot be reconstructed from aggregate counts. |
| Noise and generalizability | Only two runs per mode on one frozen PR and one time window. ABBA balances order only partially; model variance, caching, queueing and latency fluctuations remain. No statistical equivalence or general speedup guarantee is established. |
| Production integration | NOT RUN in this experiment. Actual GitHub comment writes, status projection, automatic continuation and production parallel review together still need observation in normal use. |

Although the snapshot and execution cap were identical, the real planner adapts batches to partial coverage and prior findings. Parallel prompts do not receive findings from the other still-running batch. Therefore the exact assigned paths, input contexts and review effort are not guaranteed to match across arms. This is an end-to-end comparison of the existing adaptive executor under the same cap, not a strictly identical-task microbenchmark. No claim of unchanged defect-detection quality, precision/recall or full-scope coverage is supported.

### Performance decision

Both observed two-slot runs were faster than both observed serial runs; the observed 1.53x ratio supports the practical value of bounded parallel scheduling in this sample. In run 2, slot 2 finished at 103.0 s while the next call waited until 204.2 s; in run 3, the next call after the third execution began at 278.5 s. The pre-fix shrink gate could delay otherwise independent work. The later removal of that gate is a distinct scheduler change, covered by deterministic tests; a possible approximately 1.8x speedup is an **unverified estimate**, not a result of run 46642350322. The 1.5–2x target is not yet established for the final implementation or other PRs.

The pilot supports a performance decision, subject to the explicit limits above. Quality equivalence remains unverified; it should be evaluated with adjudicated defects (the separate #140 quality study), rather than inferred from finding counts. No additional paid experiment was performed to complete this report, and missing evidence has not been reconstructed or invented.
