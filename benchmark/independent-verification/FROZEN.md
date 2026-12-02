# #145 frozen design (written before any reviewer session on the cases)

Frozen: 2026-12-02, before sessions 6+. Sessions already used (infrastructure only, no case reviewed): 5 of 24 — 1 smoke, 4 permission-config probes (OpenCode tool name is `shell`; the V1 `bash` key and `OPENCODE_CONFIG_CONTENT` are not honored; a project-level `opencode.json` with V2 `permissions` is, verified via `opencode debug agents`). 19 remain.

## Case and ground truth (reused, not re-derived)
Transport-all `6806f07289a5eaffcfe2f7ab9435760c9caa40ca..702e2426a4400489de7b51ae0807b328e42c5bb6` (full diff sha256 `f1496063…8bd6` checked by build-cases.py). Workloads W1–W4 and ground truth GT-01..GT-10 are exactly those frozen in #140/#144 (`benchmark/review-quality/manifest-round2.json`, `ground-truth.json`). Evaluator data is never copied into reviewer-visible dirs. P0–P2 root causes in scope: W1 GT-01; W2 GT-06; W3 GT-07, GT-08; W4 GT-03, GT-04 = **6**. P3 (GT-09, GT-10) tracked separately. Both are historical, so this is a *diagnostic* sample (one repository, one change) with no true held-out: models cannot be shown never to have seen it (public repo, public review report).
Reviewer-visible per workload: REQUIREMENTS.md (full), change.diff (assigned slice), old/ and new/ full trees (AGENTS.md/CLAUDE.md removed), nothing else. No git history, no review report, no fix.

## Arms, models, allocation (19 remaining sessions)
| Arm | Engine / model | Mode | Sessions |
| --- | --- | --- | --- |
| R | Codex CLI, subscription default model, `-s read-only` | static reference | 4 (W1–W4) |
| S | OpenCode `opencode-go/deepseek-v4-pro`, shell denied | static | 4 |
| V | same model, shell allowed inside sandbox-exec (no writes outside scratch, secret dirs unreadable), probes in `probe/` | active verification | 4 |
| P | best viable arm of S/V rerun as 2 concurrent lanes (W1+W2, then W3+W4) vs its serial wall times | parallel | 4 |
| Reserve | 3: (a) full-PR feasibility of the best candidate; (b) escalation to a stronger Go model on workloads it missed; (c) shadow on a real recent PR | conditional | ≤3 |
Failed launches, timeouts and retries consume allocation; no retries by default. Per-session timeout 900 s; same prompt text across arms (active adds one paragraph). Effort/variant left at provider default and recorded. Only `opencode-go/*` routes (never `opencode/*` Zen pay-as-you-go). Extra Usage is owner-attested OFF; a quota rejection stops that arm.
Residual isolation limit: the sandbox denies writes outside scratch and reads of credential dirs but does not block network egress (OpenCode needs the model API). Reviewed code is the owner's own public repo.

## Scoring (frozen)
- A target is *detected* if a reported P0–P2/P3 finding names the decisive file/mechanism of the GT entry (root cause, not just the file), adjudicated against `ground-truth.json`; partial/adjacent = *not detected* but noted.
- Novel findings are independently validated by reading old/new code: *valid*, *false positive* (unsupported, or contradicted by old code/requirements), *unverified*. A false P0–P2 on a defect-free claim = unsupported blocking false positive.
- Workload decision: BLOCK with ≥1 detected P0–P2 target = correct block; PASS = false pass (known-defective); UNCERTAIN counts as unusable, never as success. Technical failure = incomplete, never PASS.
- Advance threshold: ≥5/6 (80%) P0–P2 root causes, zero false passes on workloads with P1 (W1), no unsupported blocking false positive. Denominators and exact confidence limits reported (n=6: 5/6 has 95% CI ≈ 36–99%). Adjudicator is the Builder (not blind to arms); mitigated by the frozen GT and recorded evidence.
- Speed: parallel viable only if ≈1.5x matched wall-clock speedup with no extra miss.
- No clean-control workload exists in this case; precision is measured only through novel-finding adjudication (limitation).

## Deviations after freezing (recorded, not retroactive)
1. Codex reference unavailable (usage limit until Dec 4): replaced by Claude Opus 5.5 static; the failed Codex launch consumed a session.
2. Go 5-hour limit hit after Pro runs; relaunches during the reset window failed at launch and consumed 3 more sessions (Pro-active W3/W4 reruns, Flash W1). Pro-active W3/W4 were therefore not completed.
3. Owner instruction after the Pro runs: prioritize Flash (`deepseek-v4.1-flash`) active verification, no Pro reruns, no parallel experiment. Only Flash W1 (completed) and W2 (timeout) fit the remaining budget with one session reserved for independent review. Holdout, clean control and W3/W4 for Flash were not run.
4. `execute` tool discovered to bypass the static `shell` deny; denied from Flash runs onward.
