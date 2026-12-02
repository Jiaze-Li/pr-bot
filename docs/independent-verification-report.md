# Independent native-agent verification: research report (#145)

**Recommendation: No-Go for this research route as a replacement or gate. Do not retire or replace pr-bot, do not integrate into Delivery, and do not claim production readiness.** No tested arm reached the frozen advance threshold (>= 5 of 6 P0-P2 root causes, no false pass on the P1 case). One signal is worth a narrowly scoped follow-up: active verification (running probes) found the one P1 defect that every static review, including the strong reference, missed. It is a single observation on one case.

Archived research: [PR #145](https://github.com/Jiaze-Li/pr-bot/pull/145), original immutable commit [49d77f9](https://github.com/Jiaze-Li/pr-bot/commit/49d77f98b2d4fba7681f142bc2f3fc917a50c421). This report consolidates the [task](https://github.com/Jiaze-Li/pr-bot/blob/49d77f98b2d4fba7681f142bc2f3fc917a50c421/docs/independent-verification-research.md), [preflight](https://github.com/Jiaze-Li/pr-bot/blob/49d77f98b2d4fba7681f142bc2f3fc917a50c421/docs/independent-verification-preflight.md) and [frozen design](https://github.com/Jiaze-Li/pr-bot/blob/49d77f98b2d4fba7681f142bc2f3fc917a50c421/benchmark/independent-verification/FROZEN.md). [Raw evidence and experiment scripts](https://github.com/Jiaze-Li/pr-bot/tree/49d77f98b2d4fba7681f142bc2f3fc917a50c421/benchmark/independent-verification) remain in the original research snapshot, not in the main working tree. The original report describes the logs as redacted; they were not independently audited during closeout.

## What was run
Case: Transport-all `6806f07..702e242`, workloads W1-W4 and ground truth GT-01..GT-10 reused from #140/#144 (not re-derived). P0-P2 root causes in the four workloads: **6** (GT-01 in W1; GT-06 in W2; GT-07, GT-08 in W3; GT-03, GT-04 in W4). Reviewers saw only the requirements, the assigned diff slice and old/new trees.

| Arm | Engine / model | Mode |
| --- | --- | --- |
| Rc | Claude Code, Opus 5.5 (reference; Codex was out of quota until Dec 4) | static, read-only tools |
| S | OpenCode Go `deepseek-v4-pro` (variant `default`) | static |
| V | same model | active: shell allowed in sandbox-exec, probes |
| F | OpenCode Go `deepseek-v4.1-flash` (console label "DeepSeek V4.1 Flash 1017"; variant `default`; effort not selectable/verifiable) | active |

## Results (adjudicated by the Builder against the frozen ground truth; not blind)
Detected = a finding names the decisive mechanism of the GT entry, whatever its severity. "Decision" is the workload verdict.

| Arm | W1 (GT-01 P1) | W2 (GT-06) | W3 (GT-07, GT-08) | W4 (GT-03, GT-04) | P0-P2 root causes | Wall time (completed sessions) |
| --- | --- | --- | --- | --- | --- | --- |
| Rc Opus static | miss, UNCERTAIN | hit (called P1) | GT-07 hit (inside a P2 finding on GT-05's dialog defect, which also earned BLOCK); GT-08 miss; GT-09, GT-10 hit (P3) | 0/2, BLOCK on P2/P3 side findings | **2/6** | 99, 157, 71, 111 s |
| S Pro static | miss, **PASS** | hit | GT-07 named but rated P3 -> **PASS**; GT-09 hit; GT-08 miss | 0/2, UNCERTAIN | **2/6** (1/6 with a blocking verdict) | 576, 713, 729, 768 s |
| V Pro active | **hit, executed repro** | hit (probe confirmed) | not completed (quota 429 mid-run) | not run (429) | 2/2 of completed, **2/6** overall | 705, 851 s |
| F Flash active | miss, **PASS** (70 shell calls, 0 findings) | timeout at 900 s, no verdict | not run | not run | **0/6** | 801 s; 900 s timeout |

Thresholds: advance needed >= 5/6, zero false pass on W1, no unsupported blocking false positive. **Not met by any arm.** (Correction after independent review: Opus W3 was first scored as a miss for GT-07 although its F1 evidence names the loosened `assertEqual(len(page.later), 1)` -> `assertGreaterEqual`; the same standard that credited Pro static applies.) Denominator is tiny: 5/6 would have a 95% CI of roughly 36-99%, and 2/6 of roughly 4-78%; nothing here is a rate.

Findings by evidence level:
- **Confirmed (executed):** V found GT-01 by running a differential probe and reproducing `NameError` (command and output are in `archive/V-W1/result.json`). Neither Opus static (UNCERTAIN, one P3), Pro static (PASS) nor Flash active (PASS) found it, even though Flash ran 70 shell commands including the in-scope tests, which pass and so do not cover the path.
- **Static-only observation:** the strong reference and the weaker static model tied on this case (Opus 2/6, Pro 2/6, the same hits: GT-06 and GT-07). Opus was ~7x faster (about 70-160 s vs 576-768 s per workload; different engines, so not a pure model comparison) with 0.7-1.5M input tokens per session (an order of magnitude above Pro's 0.16-0.28M, largely cached reads) and a nominal API cost of $0.8-1.3 per workload under a subscription, not a bill.
- **Severity calibration is unreliable:** Pro static named GT-07 but rated it P3 (workload PASS); Opus rated GT-06 P1 vs the frozen P2.
- **Unsupported blocking false positives:** none were identified, but the novel P1-P3 findings (Opus W2 F2-F3, W3 F2-F6, W4 F1-F5; Pro W2/W4 extras) were **not independently adjudicated** per the frozen procedure; several overlap items in the independent Transport-all #8 report, which was only a lead list. Precision is therefore not measured (no clean control).
- **Flash vs Pro:** on the one comparable workload (W1) Flash missed what Pro caught; on W2 Flash timed out where Pro finished in 851 s. n=1-2, so this does not show Flash is worse in general; it does not support the premise that Flash is a better active verifier here. Per-session token use was similar between the two DeepSeek models (W1: Flash 191k in / 11k out vs Pro 160k / 14k; W2: Pro 184k / 13k, Flash 223k / 17k at timeout), but Flash used more tool calls (W1: 97 vs 65; W2: 118 vs 65). The console lists the Flash monthly allowance as $100 vs $15 for Pro (not independently verified); whether that makes a Flash session cheaper on the membership quota is a hypothesis only. The actual meter is not observable from CLI/API, so quota efficiency was **not measured**.

## Quota, cost and reliability
- 23 of 24 sessions used (1 reserved for independent review). Accounting: 5 infrastructure probes; 1 Codex session lost to quota; 4 Opus; 4 Pro static; 4 Pro active (2 completed, W3 died at 330 s, W4 failed at launch); 2 Pro-active relaunches that failed at launch because the Go 5-hour window had not reset; 1 Flash launch lost to the same window; 2 Flash sessions that ran (W1 completed, W2 timed out). **Four sessions were lost to launches rejected instantly (429) and one more was cut off mid-run** (Pro-active W3): the limit did not reset on the countdown first reported, and failed launches count against the allocation.
- Go limit: roughly 10 Pro sessions of this size in about two hours exhausted the 5-hour window; the reset took several more hours. **A review gate that hits a membership limit mid-flight cannot be a blocking check without a fallback.** Extra Usage was off and the 429 shows it held; no charge was observed.
- OpenCode Go provides no CLI/API view of remaining quota; the documented usage endpoint needs an API key that is not in `auth.json` and was not extracted.
- Active sessions take 12-15 minutes each for one small slice (Pro 65 tool calls, Flash 97-118); static Pro 9.6-12.8 minutes; Opus static under 3 minutes. Frozen wall-time numbers are from strictly serial runs.

## Isolation issues found and what was done
- OpenCode v2: `bash` and `OPENCODE_CONFIG_CONTENT` permission keys are ignored; the tool is named `shell`, and only a project-level `opencode.json` with v2 `permissions` is honored (verified with `opencode debug agents`).
- In the static Pro arm a JS `execute` tool was used 7 times (read-only file access) despite `shell` being denied: static isolation was **not airtight**. Writes and credential directories were still blocked by sandbox-exec. `execute` is now denied in `run-session.py`; the Flash runs show no `execute` use, which is consistent with the deny but not proof it is enforced.
- sandbox-exec profile denies writes outside the scratch/OpenCode dirs and reads of credential dirs but **does not block network egress**. Active verification ran model-issued commands with that residual risk; only the owner's own public repository was reviewed.
- Codex was rejected after the quota error; the `codex exec` path also loads the user's MCP servers, which would need isolating before any use.

## Not established (do not infer)
- **Generalization**: one repository, one change, six P0-P2 targets, one pass per cell; the case is public, so contamination in training data cannot be excluded.
- **False-positive rate**: no clean control and no held-out PR were run; budget was exhausted by quota failures. Precision is only that of adjudicated novel findings.
- **W3/W4 for active verification, and Flash/Pro W3-W4**: not completed.
- **Parallelism**: not tested (explicitly deferred by the owner); no speedup claim.
- **Production readiness: none.** Do not describe any arm as ready.
- **Adjudication independence**: scored by the Builder against a frozen key (not blind). One independent read-only review (session 24) checked numbers and adjudications against the archive and caught the Opus W3 mis-score above; its other minor points (unadjudicated novel findings, Flash tool counts, Opus tokens, speculative cost inference) are fixed in this version. Only one review round was affordable under the 24-session cap, so the corrected report was not re-reviewed.
- **Reference arm isolation**: the Opus arm's read-only tool restriction (`--tools Read,Grep,Glob`) has no recorded enforcement evidence beyond the tool counts observed (Read/Grep/Glob only).

## Delivery / pr-bot implications
No migration. Keep pr-bot's exact-HEAD trusted-result and branch-protection contracts untouched. If a follow-up is justified, the smallest next experiment is: (1) a larger, frozen, multi-repo set with clean controls; (2) active verification limited to risk-sensitive diffs and run as an additional non-blocking lane next to the existing review; (3) a quota-aware fallback so a 429 degrades to "not reviewed" rather than a pass or a hang. Cheap deterministic checks (e.g. lint for the comprehension-variable class) may find GT-01-like defects without a model and should be compared first.

## Closeout (2026-12-02)
The No-Go conclusion stands. Subsequent [deterministic validation](deterministic-validation-pilot.md) found GT-01 using Ruff and Pyright. [Delivery #39](https://github.com/Jiaze-Li/agent-delivery/pull/39) and [#40](https://github.com/Jiaze-Li/agent-delivery/pull/40) adopted evidence-based verification while preserving the existing pr-bot review contract. Close this research route; no additional model experiment or production integration is authorized. Reassess review strategy only after actual Delivery usage provides evidence. This closeout does not claim live validation of the new Skill.

## Reproduce
`python3 benchmark/independent-verification/build-cases.py <Transport-all clone with fork remote nbb2026> <out>` then `run-session.py` per arm (see FROZEN.md). Live sessions need an authorized OpenCode Go login and Claude subscription and are subject to the limits above.
