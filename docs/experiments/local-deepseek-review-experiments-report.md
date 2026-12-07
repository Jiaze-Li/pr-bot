# Local OC/DeepSeek Review Strategy Experiments — Report

Experiment report for [task brief](../local-deepseek-review-experiments-task.md) (PR #165, baseline `edb6ea5fc2a81afe4c8726a9cec0a9d007a79dc9` post-#163). All 36 authorized executions (1 OC CLI preflight + 35 local `runDeepSeek` replay runs) completed with no GitHub writes and no production code changes. Sanitized per-run records: [local-deepseek-review-experiments.jsonl](local-deepseek-review-experiments.jsonl).

## 1. Executive Conclusion & Recommendation

1. **Primary failure mechanism established:** On `deepseek-v4.1-flash` via OpenCode Go, **>99% of elapsed time is API request time (`api_ms`)** alongside high `thoughts_tokens`; local tool execution (`Read`/`Glob`/`Grep`) took `< 1.2 s` per run (max `1,124 ms`) with `0` duplicate reads. Under `baseline_high` (`effort: 'high'`, `maxTurns: 14`), 3 of 6 runs (`pr-bot#160`, `agent-delivery#50`, `pr-bot#159`) hit the `480 s` hard timeout (`thoughts_tokens`: 19,475–22,627), including `~160 s` `slowest_phase: "final"` timeouts (`timeout_before_headers`).
2. **`effort: 'low'` alone is insufficient (`3/5` usable, median `237.1 s`):** It cut voluntary-finish latency by ~32–51% (`pr-bot#161` `159.4 s → 108.8 s`; `SpinLab#302@4f6c7f3` `212.7 s → 103.8 s`) and preserved both core P1/P2 defects, but still burned 20,514–22,256 `thoughts_tokens` and failed via `wall_time` on `pr-bot#160` (`480.1 s`) and `agent-delivery#50` (`393.1 s`).
3. **`effort: 'none'` (`thinking: disabled`) is unacceptable (`4/7` usable, median `30.5 s`):** It missed the core nearest-zero/ambiguous-crossing P2 defect on `SpinLab#302@4f6c7f3`, failed schema validation on `SpinLab#302@62c645f` (`$.findings[0].path_hint is not allowed`), and triggered OpenCode Go HTTP `429` rate limits at concurrency 3.
4. **Tighter turn cap (`low_turns8`: `effort: 'low'`, `maxTurns: 8`) exposed Stage B `final` truncation:** On `pr-bot#160` (`321.9 s` total) and `agent-delivery#50` (`474.5 s` total), Stage B (`slowest_phase: "final"`, `thinking: enabled`) spent **185.3–218.6 s in a single turn** (`slowest_ms`, leaving `103.3 s` across all other turns on `pr-bot#160`), blew past `max_tokens: 16,384` (`thoughts_tokens` 22,743–41,061), and was discarded (`truncation_discarded`).
5. **Best candidate — `low_turns8_final_nothink` (`7/9` = 78% usable, median `156.1 s`, range `46.0–237.5 s`, 0 timeouts, 0 truncations, 0 rate limits):** Keeping `effort: 'low'` (`thinking: enabled`) during Stage A exploration (`maxTurns: 8`, i.e. up to 6 exploration turns) and setting Stage B (`final`/`recovery`/`repair`) to `thinking: { type: 'disabled' }` eliminated every timeout and truncation across all 5 cases. Its only 2 failures (`pr-bot#159`, `agent-delivery#50` repeat) were minor Stage B JSON schema slips (`$.findings[2].path is required`, `$.findings[0].failure_path_extra is not allowed`) that `finishReviewText` currently does not send to `FORMAT REPAIR ONLY.`.

### Recommended Strategy for GitHub PRBot (for Owner Decision)

Implement a small, reversible provider/config change in a follow-up PR:
1. **Stage A (`explore`):** Set `DEEPSEEK_REASONING_EFFORT=low` (or default `low` for `deepseek-v4.1-flash` on OpenCode Go) and tighten `maxTurns` from `14` to `8–10` (6–8 exploration turns) so Stage A finishes well before the `320 s` exploration deadline.
2. **Stage B (`final` / `recovery` / `repair`, `tool_choice: 'none'`):** Set `thinking: { type: 'disabled' }` (and omit `reasoning_effort`) in `scripts/deepseek-provider.mjs` once exploration is complete—serialization of already-reasoned findings does not need 16k+ reasoning tokens.
3. **One-turn schema repair:** Extend `finishReviewText` in `scripts/provider-common.mjs` so minor per-finding Stage B JSON shape errors (`missing_required_field` on finding fields, `forbidden_field`, `invalid_type`) also trigger the existing single `FORMAT REPAIR ONLY.` turn (currently `finishReviewText` only handles `lengthRepairPlan` bounds/aliases and `missingCorePlan` top-level fields).
4. **Real-GitHub confirmation plan:** Deploy on `Jiaze-Li/pr-bot` + `Jiaze-Li/SpinLab` at ordinary concurrency `3` and observe 10–15 consecutive non-draft PRs (measuring primary usable rate, `lite_execution` duration, fallback rate, and P0–P2 defect/blocker quality) before rolling out further.

---

## 2. Equivalence Matrix (GitHub PRBot vs Local Replay)

| Dimension | GitHub PRBot (Production) | Local Replay Harness | Equivalence / Notes |
|---|---|---|---|
| Endpoint & Model | `https://opencode.ai/inference/go/openai/v1`, `deepseek-v4.1-flash` | Identical (`OPENCODE_GO_BASE_URL`, `DEFAULT_OPENCODE_GO_MODEL`) | Exact match (`resolved_model: deepseek-v4.1-flash`) |
| Provider Adapter | `scripts/deepseek-provider.mjs` (`runDeepSeek`) | Exact copy for baseline/low/none/turns8; `finalThinkingDisabled` arm modifies only Stage B `thinking`/`reasoning_effort` | Exact for Arms 1–3; 3-line opt-in delta for Arms 4–5 |
| Prompt & Schema | `buildLitePrompt`, `LITE_RESULT_SCHEMA`, `schemaInstruction` | Imported directly from `scripts/review-lite.mjs` & `review-lite-output.mjs` | Exact match |
| Tool Gateway | `ReadOnlyToolGateway` (`Read`, `Glob`, `Grep`) | Imported directly from `scripts/tool-gateway.mjs` on `git archive` `safe-target` + `base-target` | Exact match (no `.git`, read-only) |
| Host Evaluation | `evaluateExecution` | Imported directly from `scripts/review-lite-output.mjs` | Exact match |
| Historical Inputs | PR diff, title/body, merge-base, assigned blockers | Reconstructed from exact `baseSha`..`headSha` and `gh pr view` metadata | `pr-bot#161` & `pr-bot#159` use squash merge commits on `main`; `SpinLab#302@4f6c7f3` uses PR #302's final title/body |
| Network / Runner | GitHub Actions runner | Local macOS host, concurrency `3` (except Arm 2 retry at `1`) | Local latency is directional, not an absolute GH prediction |

---

## 3. Experimental Configurations

All replay arms used `maxBudgetUsd: 0.50`, `timeoutMs: 480000` (`320 s` exploration deadline), `maxOutputTokens: 16384`, `explorationJsonMode: false`, and DeepSeek nominal prices (`$0.28`/`$0.028`/`$0.42` per MTok input/cached/output). Outgoing request inspection confirmed `reasoning_effort` (`'high'` / `'low'` / omitted) and `thinking.type` (`'enabled'` / `'disabled'`) were sent as configured.

| Arm | `effort` | `maxTurns` (explore cap) | Stage B `thinking` | Purpose |
|---|---|---|---|---|
| `baseline_high` | `high` | 14 (12) | `enabled` (`low`) | Post-#163 production baseline |
| `effort_low` | `low` | 14 (12) | `enabled` (`low`) | Test `reasoning_effort: 'low'` alone |
| `effort_none` | `none` | 14 (12) | `disabled` | Test `thinking: disabled` end-to-end |
| `low_turns8` | `low` | 8 (6) | `enabled` (`low`) | Test `low` + tighter exploration cap |
| `low_turns8_final_nothink` | `low` | 8 (6) | `disabled` | Test `low` + `maxTurns: 8` + Stage B `thinking: disabled` |
| `high_turns8_final_nothink` | `high` | 8 (6) | `disabled` | Isolate `high` vs `low` with `maxTurns: 8` + Stage B `thinking: disabled` |

---

## 4. Benchmark Cases

| Case ID | Repo / PR | Base..Head | Files / Diff | Historical / Ground-Truth Role |
|---|---|---|---|---|
| `pr-bot-161` | `Jiaze-Li/pr-bot#161` | `3ed44bc..b839cd2` | 4 / 13.3 KB | Historical normal finish (`133 s`, 8 turns, `READY`) |
| `pr-bot-160` | `Jiaze-Li/pr-bot#160` | `8f1fe53..d9e3819` | 8 / 44.8 KB | Historical `wall_time_failed` (`478 s`, Gemini fallback `READY`) |
| `agent-delivery-50` | `Jiaze-Li/agent-delivery#50` | `12a3579..fa45b1e` | 9 / 47.0 KB | Historical `wall_time_failed` (`483 s`, 8 turns, Gemini fallback `READY`) |
| `spinlab-302-defect` | `Jiaze-Li/SpinLab#302` | `e762857..4f6c7f3` | 4 / 18.4 KB | Known-defect case: 2 core P2/P1 issues (version-marker migration missing; nearest-zero ambiguous crossing selection) |
| `spinlab-302-rereview` | `Jiaze-Li/SpinLab#302` | `e762857..62c645f` | 7 / 33.4 KB | Known-blocker re-review: 3 assigned P2 blockers (`F-de74f241`, `F-9bcdfd29`, `F-79c23ef5`), all `FIXED` |
| `pr-bot-159` *(held-out)* | `Jiaze-Li/pr-bot#159` | `28a72e4..8f1fe53` | 5 / — | Held-out case (historical pre-#163 `449 s` malformed) |

---

## 5. Results Summary by Arm

| Arm | n | Usable | Median (s) | Range (s) | Total Nominal Cost | Failure Breakdown |
|---|---:|---:|---:|---:|---:|---|
| `baseline_high` | 6 | 3/6 (50%) | 355.4 | 159.4–480.0 | $0.1818 | 3× `wall_time` (`480.0 s`) |
| `effort_low` | 5 | 3/5 (60%) | 237.1 | 103.8–480.1 | $0.1435 | 1× `wall_time` (`480.1 s`), 1× `wall_time_discarded` (`393.1 s`) |
| `effort_none` | 7 | 4/7 (57%) | 30.5 | 16.1–63.0 | $0.1292 | 2× HTTP `429` (at concurrency 3), 1× `malformed` (`path_hint`) |
| `low_turns8` | 5 | 3/5 (60%) | 109.0 | 107.0–474.5 | $0.1265 | 2× `truncation_discarded` (Stage B `final` `length`) |
| `low_turns8_final_nothink` | 9 | **7/9 (78%)** | **156.1** | **46.0–237.5** | $0.2474 | 2× `malformed` (`path` required; `failure_path_extra`) |
| `high_turns8_final_nothink` | 3 | 2/3 (67%) | 129.2 | 95.9–329.9 | $0.0921 | 1× `malformed` (`prior_findings` required) |

Total nominal cost across all 35 replay runs: **$0.9205** (well below the $18 ceiling).

---

## 6. Paired Comparisons & Quality Checks

### Paired Latency & Usability (Core 5 Cases, Seconds)

| Case | `baseline_high` | `effort_low` | `effort_none` | `low_turns8` | `low_turns8_final_nothink` | `high_turns8_final_nothink` |
|---|---:|---:|---:|---:|---:|---:|
| `pr-bot-161` | 159.4s ✓ | 108.8s ✓ | 29.8s ✓ | 107.5s ✓ | **46.0s ✓** | — |
| `pr-bot-160` | 480.0s ✗ (`wall`) | 480.1s ✗ (`wall`) | 37.5s ✓ | 321.9s ✗ (`trunc`) | **172.0s ✓ / 170.9s ✓** | 95.9s ✓ |
| `agent-delivery-50` | 480.0s ✗ (`wall`) | 393.1s ✗ (`wall_disc`) | 30.5s ✓ | 474.5s ✗ (`trunc`) | **237.5s ✓** / 200.4s ✗ (`malf`) | 329.9s ✓ |
| `spinlab-302-defect` | 212.7s ✓ | 103.8s ✓ | 21.9s ✗ (`429`) / 36.6s ✓ | 107.0s ✓ | **58.1s ✓ / 82.1s ✓** | 129.2s ✗ (`malf`) |
| `spinlab-302-rereview` | 230.8s ✓ | 237.1s ✓ | 16.1s ✗ (`429`) / 63.0s ✗ (`malf`) | 109.0s ✓ | **77.4s ✓** | — |
| `pr-bot-159` *(held-out)* | 480.0s ✗ (`wall`) | — | — | — | 156.1s ✗ (`malf`) | — |

### Verified Defect & Blocker Quality

- **`spinlab-302-defect` (known defects: missing version-marker migration; nearest-zero ambiguous crossing):**
  - `baseline_high` (#8, `212.7 s`): Caught **both** (`P1` migration + `P2` ambiguous crossing).
  - `effort_low` (#9, `103.8 s`): Caught **both** (`P1` migration + `P2` ambiguous crossing).
  - `effort_none` (#17, `36.6 s`): Caught migration (`P2`) + 1 `P3` nit, **missed** the ambiguous crossing defect (`F-9bcdfd29`).
  - `low_turns8` (#22, `107.0 s`): Caught **both** (`P1` migration + `P2` ambiguous crossing).
  - `low_turns8_final_nothink`: Run #27 (`58.1 s`) caught migration (`P2`) but missed ambiguous crossing; Run #31 (`82.1 s`) caught **both** (`P1` migration + `P2` ambiguous crossing).
- **`spinlab-302-rereview` (3 assigned P2 blockers, all `FIXED`):**
  - All usable runs (`baseline_high` #11, `effort_low` #10, `low_turns8` #23, `low_turns8_final_nothink` #28) returned `prior_findings` for all 3 assigned IDs and passed host validation. Run #28 (`77.4 s`) also surfaced a real domain-layer P2/P3 edge case (`F-66ec3206` in the historical PR).
- **`pr-bot-160` & `agent-delivery-50` (`low_turns8_final_nothink`):**
  - `pr-bot-160` (#25, #32) reported 2–3 findings (including valid `lite_scope` log/edge-case observations and 1 arguable false-positive on `invalid scope` skipping); `agent-delivery-50` (#26) reported 3 findings (including a real interim-`IN_PROGRESS` edge case).

---

## 7. Complete Execution Log (All 36/36 Runs)

Slot 1 was the minimal OC CLI entitlement preflight (`opencode run --archived -m opencode-go/deepseek-v4.1-flash --format json "Reply with exactly OK"`, succeeded in ~1 s, 8,813 input / 3 output / 0 reasoning tokens). Slots 2–36 were `runDeepSeek` local replay runs:

| Slot | Arm | Case | Usable | Outcome | Stop | Sec | Turns | Tools | Thoughts | Out | Cost ($) | Findings | Error / Note |
|---:|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | `oc_cli_preflight` | trivial | ✓ | ok | stop | ~1.0 | 1 | 0 | 0 | 3 | 0.0000 | — | Entitlement preflight |
| 2 | `baseline_high` | `pr-bot-161` | ✓ | accepted | voluntary | 159.4 | 8 | 12 | 9164 | 10296 | 0.0181 | 0 | |
| 3 | `effort_low` | `pr-bot-161` | ✓ | accepted | voluntary | 108.8 | 12 | 12 | 7673 | 8768 | 0.0180 | 1 | |
| 4 | `baseline_high` | `pr-bot-160` | ✗ | adapter_failed | wall_time | 480.0 | 10 | 15 | 20677 | 21598 | 0.0323 | — | Timed out 480s (`final` 160s) |
| 5 | `effort_low` | `pr-bot-160` | ✗ | adapter_failed | wall_time | 480.1 | 13 | 14 | 22256 | 23013 | 0.0452 | — | Timed out 480s |
| 6 | `effort_low` | `agent-delivery-50` | ✗ | wall_time_discarded | wall_time | 393.1 | 10 | 15 | 20514 | 21289 | 0.0394 | 0 | Discarded (wall_time) |
| 7 | `baseline_high` | `agent-delivery-50` | ✗ | adapter_failed | wall_time | 480.0 | 8 | 11 | 22627 | 23215 | 0.0320 | — | Timed out 480s (`final` 160s) |
| 8 | `baseline_high` | `spinlab-302-defect` | ✓ | accepted | turn_limit | 212.7 | 13 | 17 | 11501 | 13303 | 0.0305 | 2 | Caught both P1/P2 |
| 9 | `effort_low` | `spinlab-302-defect` | ✓ | accepted | voluntary | 103.8 | 7 | 9 | 5246 | 6568 | 0.0113 | 2 | Caught both P1/P2 |
| 10 | `effort_low` | `spinlab-302-rereview` | ✓ | accepted | voluntary | 237.1 | 12 | 15 | 15368 | 17556 | 0.0296 | 0 | 3 priors verified |
| 11 | `baseline_high` | `spinlab-302-rereview` | ✓ | accepted | voluntary | 230.8 | 11 | 14 | 18502 | 20421 | 0.0291 | 0 | 3 priors verified |
| 12 | `effort_none` | `pr-bot-161` | ✓ | accepted | turn_limit | 29.8 | 13 | 15 | 0 | 1195 | 0.0145 | 0 | |
| 13 | `effort_none` | `pr-bot-160` | ✓ | accepted | turn_limit | 37.5 | 13 | 15 | 0 | 1132 | 0.0372 | 0 | |
| 14 | `effort_none` | `agent-delivery-50` | ✓ | accepted | voluntary | 30.5 | 9 | 12 | 0 | 1137 | 0.0153 | 1 | P3 only |
| 15 | `effort_none` | `spinlab-302-defect` | ✗ | adapter_failed | unknown | 21.9 | 8 | 14 | 0 | 950 | 0.0087 | — | HTTP 429 rate limit |
| 16 | `effort_none` | `spinlab-302-rereview` | ✗ | adapter_failed | unknown | 16.1 | 8 | 10 | 0 | 721 | 0.0081 | — | HTTP 429 rate limit |
| 17 | `effort_none` | `spinlab-302-defect` | ✓ | accepted | voluntary | 36.6 | 12 | 16 | 0 | 1711 | 0.0118 | 2 | Missed F-9bcdfd29 |
| 18 | `effort_none` | `spinlab-302-rereview` | ✗ | adapter_failed | turn_limit | 63.0 | 13 | 18 | 0 | 2495 | 0.0335 | — | Malformed (`path_hint`) |
| 19 | `low_turns8` | `pr-bot-161` | ✓ | accepted | voluntary | 107.5 | 6 | 7 | 5522 | 6490 | 0.0096 | 1 | |
| 20 | `low_turns8` | `pr-bot-160` | ✗ | truncation_discarded | turn_limit | 321.9 | 8 | 10 | 22743 | 23529 | 0.0343 | 0 | Stage B `final` 218.6s trunc |
| 21 | `low_turns8` | `agent-delivery-50` | ✗ | truncation_discarded | turn_limit | 474.5 | 8 | 11 | 41061 | 42062 | 0.0501 | 1 | Stage B `final` 185.3s trunc |
| 22 | `low_turns8` | `spinlab-302-defect` | ✓ | accepted | turn_limit | 107.0 | 7 | 10 | 5131 | 6416 | 0.0139 | 2 | Caught both P1/P2 |
| 23 | `low_turns8` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 109.0 | 7 | 8 | 7267 | 8758 | 0.0187 | 0 | 3 priors verified |
| 24 | `low_turns8_final_nothink` | `pr-bot-161` | ✓ | accepted | turn_limit | 46.0 | 7 | 10 | 1602 | 2400 | 0.0132 | 0 | |
| 25 | `low_turns8_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 172.0 | 7 | 12 | 11700 | 13884 | 0.0407 | 3 | |
| 26 | `low_turns8_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 237.5 | 7 | 10 | 19048 | 20566 | 0.0361 | 3 | |
| 27 | `low_turns8_final_nothink` | `spinlab-302-defect` | ✓ | accepted | turn_limit | 58.1 | 7 | 9 | 3205 | 4392 | 0.0131 | 1 | Missed F-9bcdfd29 |
| 28 | `low_turns8_final_nothink` | `spinlab-302-rereview` | ✓ | accepted | turn_limit | 77.4 | 7 | 12 | 3937 | 5609 | 0.0259 | 1 | 3 priors verified + P2 |
| 29 | `baseline_high` | `pr-bot-159` | ✗ | adapter_failed | wall_time | 480.0 | 12 | 17 | 19475 | 20708 | 0.0399 | — | Timed out 480s |
| 30 | `low_turns8_final_nothink` | `pr-bot-159` | ✗ | adapter_failed | turn_limit | 156.1 | 7 | 9 | 9275 | 10726 | 0.0335 | — | Malformed (`path` required) |
| 31 | `low_turns8_final_nothink` | `spinlab-302-defect` | ✓ | accepted | voluntary | 82.1 | 6 | 9 | 4442 | 5798 | 0.0085 | 2 | Caught both P1/P2 |
| 32 | `low_turns8_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 170.9 | 7 | 9 | 10461 | 11761 | 0.0388 | 2 | |
| 33 | `low_turns8_final_nothink` | `agent-delivery-50` | ✗ | adapter_failed | turn_limit | 200.4 | 7 | 10 | 13944 | 15218 | 0.0376 | — | Malformed (`failure_path_extra`) |
| 34 | `high_turns8_final_nothink` | `pr-bot-160` | ✓ | accepted | turn_limit | 95.9 | 7 | 10 | 7113 | 7879 | 0.0343 | 0 | |
| 35 | `high_turns8_final_nothink` | `agent-delivery-50` | ✓ | accepted | turn_limit | 329.9 | 7 | 10 | 21125 | 22377 | 0.0417 | 2 | |
| 36 | `high_turns8_final_nothink` | `spinlab-302-defect` | ✗ | adapter_failed | turn_limit | 129.2 | 7 | 10 | 7064 | 8236 | 0.0160 | — | Malformed (`prior_findings` req) |

---

## 8. Uncertainty & Limitations

- **Small sample size:** 6 small PRs (4–9 files); no large multi-batch PRs were tested, and single-case variance remains (e.g. `SpinLab#302@4f6c7f3` caught 1 vs 2 core defects across two `low_turns8_final_nothink` runs).
- **Stage B schema repair hypothesis untested:** Extending `finishReviewText` repair to `missing_required_field` / `forbidden_field` when Stage B has `thinking: disabled` is inferred from the 3 `malformed` errors (#30, #33, #36) and requires verification in the follow-up PR.
- **No quality equivalence guarantee:** A bounded 36-run pilot cannot prove unchanged recall across all repositories; real-GitHub observation after deployment is required.
