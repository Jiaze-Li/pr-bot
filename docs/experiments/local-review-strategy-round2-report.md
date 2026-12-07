# Second-Round Local Review Strategy Experiments — Report

Experiment report for [local-review-strategy-round2-task.md](../local-review-strategy-round2-task.md) (PR #166, baseline `bfe34f1b9d5e56beb7945be6b7796644467fa729`). **34 of 36** authorized executions completed at ordinary concurrency `3` (4 OC CLI + 30 `runDeepSeek` replay runs; $0.7326 total nominal cost across adapter runs vs $18 ceiling; zero GitHub writes, zero production code changes). Sanitized per-run records: [local-review-strategy-round2.jsonl](local-review-strategy-round2.jsonl).

---

## 1. Executive Conclusion & Recommended Strategy

1. **#165 control reproduced on `bfe34f1` (`low_turns8_final_nothink`):** `7/8 (88%)` usable across 5 cases, median `232.0 s` (range `59.2–328.0 s`), median `15,400` `thoughts_tokens`, 0 truncations, 0 malformed outputs. Its single failure was a `328.0 s` `wall_time` exploration stop on the new 16-file held-out case (`pr-bot-155-b1`). Note `git diff edb6ea5..bfe34f1 -- scripts/` is empty: the production adapter and schema are identical to #165's baseline.
2. **Best candidate — `low_turns6_diff_first_final_nothink` (`9/10 = 90%` usable, median `117.5 s`, range `81.6–241.1 s`):** Combining `effort: 'low'`, `maxTurns: 6` (up to 4 exploration turns), Stage B `thinking: { type: 'disabled' }` (`reasoning_effort` omitted), and a concise **diff-first / selective-tool** instruction cut median latency by **49%** (`232.0 s → 117.5 s`) and median `thoughts_tokens` by **50%** (`15,400 → 7,730`) relative to `low_turns8_final_nothink`, with **0 timeouts** and **0 malformed outputs**.
3. **Recall preserved on known-defect, re-review, and held-out multi-batch cases:**
   - `spinlab-302-defect` (`2/2` usable, `81.6 s`, `90.9 s`): Caught **both** core P1/P2 defects (`hcExtractionVersion` migration missing + `0.05×Hmax` multi-crossing ambiguity) in both runs.
   - `spinlab-302-rereview` (`2/2` usable, `85.8 s`, `99.4 s`): Verified all 3 assigned P2 blockers (`FIXED`).
   - `pr-bot-155-b1` held-out 16-file case (`2/3` usable, `130.9–241.1 s`): Slot 21 caught **both** core `review-lite-plan.mjs` P2 defects (`computeCoverage` omits planned batches + split-piece double counting); Slot 29 caught the `computeCoverage` planned-batch defect (2 findings in `review-lite-plan.mjs`) without reporting split-piece double counting; Slot 30 (`132.9 s`) failed validation (`complete: false` without listing valid `not_examined` paths).
4. **Tighter `maxTurns: 4` (2 explore turns) is too tight (`3/4 = 75%` usable):** Fast on small PRs (`23.3–66.9 s`), but failed on the 16-file `pr-bot-155-b1` (`complete: false` without `not_examined`, missed `computeCoverage`/`packBatches`).
5. **OC CLI (`opencode run`) is not comparable / not a drop-in replacement (`1/4 = 25%` usable, 3× `480.0 s` timeout):** Without a step cap or Stage B `thinking: disabled`, OC CLI burned `24,944–30,087` reasoning tokens across `14–33` steps (`19–49` tool calls) until the `480 s` wall clock killed it—**exceeding the task's 14-turn per-execution cap** in Slots 8 (`28` steps) and 9 (`33` steps). In addition, `OPENCODE_CONFIG_CONTENT` permission keys were a silent **no-op** in OpenCode v2 (see [independent-verification-report.md](../independent-verification-report.md#L43): `OPENCODE_CONFIG_CONTENT` is ignored and only project-level `opencode.json` v2 `permissions` is honored), so the CLI runs had access to write-capable `shell` under `plan` agent defaults inside the isolated `/tmp` snapshot (no `sandbox-exec` wrapper was used). Stopped early at 4 runs.

### Recommended GitHub Strategy (for Implementation PR)

1. **Stage A (`explore`):** Default `DEEPSEEK_REASONING_EFFORT=low` on OpenCode Go (`deepseek-v4.1-flash`), tighten `maxTurns` from `14` to **`6`** (4 exploration turns, or `6–8` if multi-batch PRs show `complete:false` pressure), and add the 3-sentence **diff-first / selective-tool** guidance to `buildLitePrompt` in [scripts/review-lite.mjs](../../scripts/review-lite.mjs) (diff is already inlined in full; only call `Read`/`Glob`/`Grep` for concrete cross-file questions).
2. **Stage B (`final` / `recovery` / `repair`, `tool_choice: 'none'`):** Set `thinking: { type: 'disabled' }` and omit `reasoning_effort` in [scripts/deepseek-provider.mjs](../../scripts/deepseek-provider.mjs).
3. **Rollback & Limited GitHub Confirmation:**
   - **Rollback:** One-commit revert of `maxTurns` (`6 → 14`), `DEEPSEEK_REASONING_EFFORT` (`low → high`), Stage B `thinking` (`disabled → enabled`), and the 3-sentence diff-first line in `buildLitePrompt`.
   - **Confirmation:** Run on `Jiaze-Li/pr-bot` and `Jiaze-Li/SpinLab` at concurrency `3` for 10–15 consecutive non-draft PRs, monitoring primary usable rate, `lite_execution` `api_ms`, `thoughts_tokens`, fallback rate, and `complete:false` rejections.

---

## 2. OC CLI vs PRBot Adapter Equivalence & Attribution

| Dimension | PRBot Adapter (`runDeepSeek`) | OC CLI (`opencode run --agent plan`) | Impact |
|---|---|---|---|
| Model & Endpoint | `opencode.ai/inference/go/openai/v1`, `deepseek-v4.1-flash` | `opencode-go/deepseek-v4.1-flash` | Same underlying model family |
| Turn Budget | Hard `explorationTurnLimit(maxTurns)` + Stage B `tool_choice: 'none'` | Unbounded agent loop (`14–33` steps observed; Slots 8–9 exceeded 14-turn cap) | **Primary cause of 3/4 OC CLI `480 s` timeouts** |
| Stage B Finalization | Forced JSON-only turn with `thinking: disabled` | No separate Stage B; reasoning stays enabled | Stage B `thinking: disabled` prevents 185–218 s `length` truncations |
| Tool Sandbox | `ReadOnlyToolGateway` (`Read`/`Glob`/`Grep` on `safe-target` + `base-target`) | `OPENCODE_CONFIG_CONTENT` ignored in OpenCode v2; `plan` agent invoked `shell` | `OPENCODE_CONFIG_CONTENT` was a no-op; read-only CLI requires project-level `opencode.json` v2 `permissions` + OS sandbox |

**Mechanism attribution:**
- **API vs local tools:** Across all 30 adapter runs, local `tool_ms` ranged from **`13–634 ms`**; `api_ms` accounted for **`97.94%–99.99%`** of `duration_ms`.
- **API service time vs reasoning time:** Because the Chat Completions API is non-streaming, `headers_ms` combines queue, reasoning, and generation (`TIMING_NOTE` in `scripts/provider-common.mjs`). However, per-turn `headers_ms` scales tightly with `reasoning_tokens` (e.g., `172` reasoning tokens → `4.1 s`; `3,488` → `41.1 s`; `8,116` → `81.4 s`), and disabling thinking in Stage B dropped finalization turns to `6.7–11.8 s` (`0` reasoning tokens).
- **Configuration vs prompt:** Tightening `maxTurns` from `8 → 6` without changing the prompt (`low_turns6_final_nothink`) cut latency but dropped usability to `4/6` (`1` `F-de74f241` prose hallucination, `1` Stage B `path_note` forbidden field). Adding the diff-first / selective-tool instruction (`low_turns6_diff_first_final_nothink`) restored usability to `9/10` while keeping median latency at `117.5 s`.

---

## 3. Experimental Arms & Results Summary

All adapter runs used `https://opencode.ai/inference/go/openai/v1`, `deepseek-v4.1-flash`, `maxBudgetUsd: 0.50`, `timeoutMs: 480000`, `maxOutputTokens: 16384`, concurrency `3`, and DeepSeek nominal prices (`$0.28`/`$0.028`/`$0.42` per MTok).

| Arm | `effort` | `maxTurns` (explore) | Stage B `thinking` | Prompt | n | Usable | Median (s) | Range (s) | Med Thoughts | Nominal Cost |
|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|
| `oc_cli_plan` | default | unbounded (14–33 obs.) | enabled | full + schema | 4 | 1/4 (25%) | 480.0 | 200.6–480.0 | 26,208 | unmeasured (`null`) |
| `baseline_high` | `high` | 14 (12) | `enabled` (`low`) | `buildLitePrompt` | 2 | 2/2 (100%) | 203.9 | 109.6–298.2 | 17,453 | $0.0582 |
| `low_turns8_final_nothink` | `low` | 8 (6) | `disabled` | `buildLitePrompt` | 8 | 7/8 (88%) | 232.0 | 59.2–328.0 | 15,400 | $0.2505 |
| `low_turns6_final_nothink` | `low` | 6 (4) | `disabled` | `buildLitePrompt` | 6 | 4/6 (67%) | 104.8 | 55.4–276.0 | 6,957 | $0.1470 |
| `low_turns6_diff_first_final_nothink` | `low` | 6 (4) | `disabled` | **diff-first** | 10 | **9/10 (90%)** | **117.5** | **81.6–241.1** | **7,730** | $0.2108 |
| `low_turns4_final_nothink` | `low` | 4 (2) | `disabled` | `buildLitePrompt` | 4 | 3/4 (75%) | 47.7 | 23.3–89.1 | 2,713 | $0.0661 |

---

## 4. Benchmark Cases & Verified Quality

| Case ID | Repo / PR | Base..Head | Files / Diff | Role |
|---|---|---|---|---|
| `spinlab-302-defect` | `Jiaze-Li/SpinLab#302` | `e762857..4f6c7f3` | 4 / 18.4 KB | Known defects: missing `hcExtractionVersion` migration + `0.05×Hmax` crossing ambiguity |
| `spinlab-302-rereview` | `Jiaze-Li/SpinLab#302` | `e762857..62c645f` | 7 / 33.4 KB | Known-blocker re-review: 3 assigned P2 blockers (`F-de74f241`, `F-9bcdfd29`, `F-79c23ef5`), all `FIXED` |
| `pr-bot-160` | `Jiaze-Li/pr-bot#160` | `8f1fe53..d9e3819` | 8 / 44.8 KB | Historical `wall_time_failed` (`478 s` prod) |
| `agent-delivery-50` | `Jiaze-Li/agent-delivery#50` | `12a3579..fa45b1e` | 9 / 47.0 KB | Historical `wall_time_failed` (`483 s` prod) |
| `pr-bot-155-b1` *(held-out)* | `Jiaze-Li/pr-bot#155` | `70069c6..a50baab` | 16 (5 in B1) / 56.6 KB | Held-out multi-batch (3 batches); 2 core `review-lite-plan.mjs` P2 defects in batch 1 (`computeCoverage` + split-piece double counting) |

- **Residual shape/validation failures observed:**
  1. `complete: false` without `not_examined` (Slots 28, 30): occurred when `maxTurns: 4` or `maxTurns: 6` hit turn limit on the 56.6 KB `pr-bot-155-b1` batch and the model marked `complete: false` with `not_examined: []`.
  2. `$.findings[0].path_note is not allowed` (`forbidden_field`, Slot 16): Stage B `thinking: disabled` occasionally emits an extra key that `finishReviewText` currently does not strip/repair.
  3. `unassigned blocker verdict F-de74f241` (Slot 11): `SpinLab#302` PR prose mentions `F-de74f241`, and the model echoed it into `prior_findings` when `blockers` was empty.

---

## 5. Complete Execution Log (34/36 Runs)

| Slot | Arm | Case | Usable | Outcome | Stop | Sec | Turns | Tools | Thoughts | Out | Cost ($) | Findings |
|---:|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | `oc_cli_plan` | `spinlab-302-defect` | ✓ | accepted | — | 200.6 | 5 | 8 | 12379 | 1396 | — | 2 |
| 2 | `low_turns8_final_nothink` | `spinlab-302-defect` | ✓ | accepted | voluntary | 74.3 | 4 | 5 | 3467 | 4635 | 0.0095 | 2 |
| 3 | `low_turns8_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 178.4 | 7 | 11 | 9745 | 11830 | 0.0289 | 3 |
| 4 | `low_turns8_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 95.2 | 7 | 7 | 5161 | 5655 | 0.0291 | 0 |
| 5 | `low_turns8_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 287.3 | 7 | 10 | 25361 | 26021 | 0.0495 | 0 |
| 6 | `low_turns8_final_nothink` | `pr-bot-155-b1` | ✓ | accepted | turn_limit | 285.6 | 7 | 11 | 25704 | 27185 | 0.0514 | 1 |
| 7 | `low_turns8_final_nothink` | `spinlab-302-defect` | ✓ | accepted | voluntary | 59.2 | 5 | 7 | 4019 | 5332 | 0.0082 | 2 |
| 8 | `oc_cli_plan` | `spinlab-302-rereview` | ✗ | timeout (28 steps > 14 cap) | — | 480.0 | 28 | 49 | 24944 | 4431 | — | — |
| 9 | `oc_cli_plan` | `pr-bot-160` | ✗ | timeout (33 steps > 14 cap) | — | 480.0 | 33 | 33 | 27472 | 2987 | — | — |
| 10 | `oc_cli_plan` | `pr-bot-155-b1` | ✗ | timeout (14 steps) | — | 480.0 | 14 | 19 | 30087 | 1438 | — | — |
| 11 | `low_turns6_final_nothink` | `spinlab-302-defect` | ✗ | rejected (`unassigned blocker`) | voluntary | 129.4 | 4 | 6 | 9186 | 10995 | 0.0132 | 2 |
| 12 | `low_turns6_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 55.4 | 5 | 8 | 2088 | 3876 | 0.0212 | 1 |
| 13 | `low_turns6_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 80.3 | 5 | 7 | 4727 | 5751 | 0.0411 | 2 |
| 14 | `low_turns6_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 149.1 | 5 | 6 | 10290 | 10573 | 0.0261 | 0 |
| 15 | `low_turns6_final_nothink` | `pr-bot-155-b1` | ✓ | accepted | turn_limit | 276.0 | 5 | 7 | 20144 | 21650 | 0.0334 | 4 |
| 16 | `low_turns6_final_nothink` | `spinlab-302-defect` | ✗ | malformed (`path_note`) | turn_limit | 62.9 | 5 | 8 | 2844 | 4008 | 0.0119 | — |
| 17 | `low_turns6_diff_first_final_nothink` | `spinlab-302-defect` | ✓ | accepted | turn_limit | 81.6 | 5 | 6 | 3974 | 5172 | 0.0105 | 2 |
| 18 | `low_turns6_diff_first_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 99.4 | 5 | 7 | 6036 | 8239 | 0.0146 | 1 |
| 19 | `low_turns6_diff_first_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 104.1 | 5 | 8 | 6767 | 7731 | 0.0288 | 1 |
| 20 | `low_turns6_diff_first_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 143.7 | 5 | 7 | 9617 | 10941 | 0.0227 | 2 |
| 21 | `low_turns6_diff_first_final_nothink` | `pr-bot-155-b1` | ✓ | accepted | voluntary | 241.1 | 3 | 4 | 17697 | 18939 | 0.0223 | 3 |
| 22 | `low_turns6_diff_first_final_nothink` | `spinlab-302-defect` | ✓ | accepted | voluntary | 90.9 | 4 | 4 | 6177 | 7597 | 0.0093 | 3 |
| 23 | `baseline_high` | `pr-bot-155-b1` | ✓ | accepted | voluntary | 298.2 | 10 | 17 | 28093 | 30368 | 0.0459 | 2 |
| 24 | `baseline_high` | `spinlab-302-defect` | ✓ | accepted | voluntary | 109.6 | 5 | 8 | 6812 | 8337 | 0.0123 | 2 |
| 25 | `low_turns4_final_nothink` | `spinlab-302-defect` | ✓ | accepted | turn_limit | 28.6 | 3 | 4 | 393 | 1535 | 0.0073 | 2 |
| 26 | `low_turns4_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 66.9 | 3 | 4 | 3875 | 5221 | 0.0141 | 2 |
| 27 | `low_turns4_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 23.3 | 3 | 3 | 1550 | 2412 | 0.0175 | 1 |
| 28 | `low_turns4_final_nothink` | `pr-bot-155-b1` | ✗ | rejected (`not_examined`) | turn_limit | 89.1 | 3 | 5 | 9492 | 11854 | 0.0273 | 5 |
| 29 | `low_turns6_diff_first_final_nothink` | `pr-bot-155-b1` | ✓ | accepted | turn_limit | 130.9 | 5 | 6 | 12802 | 14556 | 0.0353 | 5 |
| 30 | `low_turns6_diff_first_final_nothink` | `pr-bot-155-b1` | ✗ | rejected (`not_examined`) | turn_limit | 132.9 | 5 | 5 | 8930 | 11254 | 0.0280 | 6 |
| 31 | `low_turns8_final_nothink` | `pr-bot-155-b1` | ✗ | rejected (`wall_time`) | wall_time | 328.0 | 7 | 10 | 21054 | 22272 | 0.0301 | 1 |
| 32 | `low_turns6_diff_first_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 133.5 | 5 | 8 | 8692 | 10030 | 0.0224 | 2 |
| 33 | `low_turns6_diff_first_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 85.8 | 5 | 8 | 4117 | 5548 | 0.0168 | 0 |
| 34 | `low_turns8_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 289.9 | 7 | 11 | 25070 | 26205 | 0.0439 | 2 |

---

## 6. Reproducibility Details (`low_turns6_diff_first_final_nothink`)

To reproduce the winning arm from this repository (`bfe34f1` + `OPENCODE_GO_API_KEY`):
1. **Snapshots:** Materialize `safe-target` (`headSha`) and `base-target` (`baseSha`, changed paths only) via `scripts/materialize-safe-tree.mjs`, and pack batches via `scripts/shared-diff.mjs` (`splitDiffByFile`) + `scripts/review-lite-plan.mjs` (`packBatches`).
2. **Prompt:** Generate `buildLitePrompt(...)` from `scripts/review-lite.mjs` with `maxTurns: 6`, then append verbatim:
   ```text
   Efficiency discipline (diff-first): The assigned diff is already inlined in full above. First analyze the diff directly. Only call Read/Glob/Grep if you have a specific, concrete cross-file question (e.g., verifying a caller, schema, or assigned blocker). Do not re-read assigned files just to confirm diff lines. Stop exploring and emit the final JSON as soon as your open questions are answered.
   ```
3. **Provider Request Parameters:** Call `https://opencode.ai/inference/go/openai/v1/chat/completions` (`model: 'deepseek-v4.1-flash'`, `max_tokens: 16384`, `timeoutMs: 480000`, `maxBudgetUsd: 0.50`, `maxTurns: 6` -> 4 Stage A explore turns):
   - **Stage A (`explore`):** `thinking: { type: 'enabled' }`, `reasoning_effort: 'low'`, `tools: [Read, Glob, Grep]` via `ReadOnlyToolGateway`.
   - **Stage B (`final` / `recovery` / `repair`, `tool_choice: 'none'`):** `thinking: { type: 'disabled' }`, `reasoning_effort` omitted, `response_format: { type: 'json_object' }`.

---

## 7. Limitations & Deferred Items

- **Small sample size & OC CLI caveats:** 5 historical PRs (`4–16` files); Gemini matched comparison was skipped because `GEMINI_API_KEY` was not configured and DeepSeek-focused experiments took priority. OC CLI Slots 8–9 exceeded the 14-turn limit due to missing CLI step bounds, and `OPENCODE_CONFIG_CONTENT` was ignored by OpenCode v2 (leaving `shell` enabled under `plan` defaults).
- **Deferred (not implemented here):** timeout/fallback optimization, Stage B `forbidden_field` repair governance, GitHub API transient failures, observational #163 follow-up.
