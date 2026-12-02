# Review Methodology & Task Decomposition: Design & Verification Plan

> **Status:** **CLOSED — NO-GO (Option 2 not deployed to production; no further prompt-only runs).**
> **Scope:** Research conclusions and frozen evaluation inputs for PR #143 (baseline `main@0204544`, including #142). The rejected candidate, dedicated runner and tests are deliberately not carried on main. The full experimental snapshot and collected records are preserved at [`0893c98`](https://github.com/Jiaze-Li/pr-bot/tree/0893c986b3067e456e560502b72900d5a209520a) by the research tag [`research/option2-pilot-2026-12-02`](https://github.com/Jiaze-Li/pr-bot/tree/research/option2-pilot-2026-12-02); the former archive branch is no longer needed. Production code, production configuration and frozen targets are unchanged.

Original task: investigate review organization after #140, distinguish file delivery, behavior and verifiable propositions, and test the simplest candidate before changing production. Preserve independent static review, full initial coverage, evidence-backed revision verification, P0–P2 blocking/P3 advisory semantics, #141 parallelism, #142 read visibility, and the single executor/state contract. Refactor, feature, bug-fix, test-protection and interface-consumer checks are review lenses, not runtime modes. Compare equal budgets and context with frozen evidence and clean controls; distinguish failures, evidence delivery, judgment and severity. No extra framework, scheduler or paid experiment is authorized by this closure. The [original task](https://github.com/Jiaze-Li/pr-bot/tree/0893c986b3067e456e560502b72900d5a209520a/docs/review-methodology-task.md) remains archived.

---

## 1. Epistemic Basis: Verified Facts, Inferences, and Hypotheses

| Category | Statement | Evidence Source |
| --- | --- | --- |
| **Verified Fact** | Across 36 executions in #140 (24 Round 1 + 12 Round 2 on `Transport-all`), recall on frozen targets was **0/10** in Round 1 (A–D) and **0/8** (E), **0/8** (F), **1/8** (G, GT-08 only) in Round 2. | `benchmark/review-quality/RESULTS.md`, `RESULTS-ROUND2.md`, `CLOSURE.md` |
| **Verified Fact** | Round 1 Sonnet B2 (`panel.py`, 213 KB) failed coverage because SDK offloaded 56–74 KB Read results to inaccessible files while Gateway logged 100% delivery on D/B2 (`74,207 B`) and 2 of ~4 chunks on B/B2 (`56,408 B`); cost was ~10% of $0.50 cap and 4–5 of 14 turns. | `benchmark/review-quality/FOLLOWUP.md` §B |
| **Verified Fact** | `#142` (`0204544`) landed bounded segment delivery, model-visible read attribution (`scripts/read-visibility.mjs`), read-only `base-target/` mounting (`BASE_NOTE`), and segment-scoped `coverage.complete` wording. | `scripts/review.mjs`, `scripts/review-engine.mjs`, `scripts/read-visibility.mjs` |
| **Verified Fact** | `CLOSURE.md` §1 corrected `RESULTS-ROUND2.md`: in Round 2 W2, Sonnet High (G) did **not** read `app.py:4930, 5271` (GT-06 `CURR 0`), whereas G **did** read `app.py:6308, 6320` (GT-01) and `app.py:6520-6525` (GT-03) and still did not act. | `benchmark/review-quality/CLOSURE.md` §1 |
| **Verified Fact** | `CLOSURE.md` §2 showed `maxTurns=14` did not bind Claude (`num_turns` 15–26 in G) while `explorationTurnLimit=14` bound DeepSeek (E) every run; E vs F/G is not an equal-budget comparison. | `benchmark/review-quality/CLOSURE.md` §2 |
| **Verified Fact** | Even with adjacent `-`/`+` lines in inline diffs (GT-07, GT-09, GT-10), all credited arms missed them in R1 and R2; C/B5 and E/W3 explicitly named loosened assertions and judged them acceptable/"cosmetic". | `FOLLOWUP.md` §C; `RESULTS-ROUND2.md` |
| **Inference** | Providing `base-version/` and bounded segments (#142) is **necessary** for answerability, but **insufficient** alone: G had `base-version/` and still scored 1/8. | `RESULTS-ROUND2.md` §4–5; `CLOSURE.md` §3 |
| **Hypothesis** | Generating **symbol- and hunk-grounded verification questions** directly from each batch's concrete diff changes (Option 2) will raise P0–P2 recall on DeepSeek High over the #142 baseline without increasing false positives or introducing a semantic task scheduler. | Tested in §7; failed the predeclared deployment gate. |

---

## 2. Research Question 1: Storage Units, Changed Behaviors, Verifiable Propositions & #140 Failure Analysis

### 2.1 Three Distinct Concepts
1. **Code Storage Unit (`file` / `diff` / `hunk` / `segment`)**: The physical Git/diff chunk that `planBatches` packs (`<= 10` files, `<= 70_000` bytes, plus #142 bounded segments). A storage unit is an *input delivery boundary*, not a semantic unit of correctness.
2. **Changed Behavior (有意义的变更行为)**: An observable state transition, invariant, SCPI/external side effect, UI/queue contract, or test protection semantic altered by the PR. One behavior may live in a single hunk (GT-01 loop variable), span a deleted monolith and a new module (GT-06 `safe_off_commands`), or cross 3 files (GT-03: `runner.py` -> `panel.py` -> `state.py`).
3. **Verifiable Proposition (需要验证的命题)**: A falsifiable question bound to specific symbols/changes, e.g., *"In `state.py` (`safe_off_commands`), compare against `base-target/`—was `CURR 0` intentionally removed or dropped?"* or *"In `test_ppms_run_save_zero.py`, does `assertGreaterEqual` still fail if `after(0, ...)` is replaced by a synchronous modal?"*

### 2.2 Why Current Batching Misses Defects
- **Context fragmentation**: `filePriority` (`review-shards.mjs:138-143`) assigns `0` to `tests/` and `1` to source files, pushing changed tests into separate, later batches.
- **Coverage-without-proposition incentive**: `buildPrompt` (`review.mjs:275, 296`) requires `coverage.reviewedPaths` per assigned file. Generic instructions ("trace callers and contracts") are easily satisfied superficially without falsifying specific changed behaviors.

### 2.3 Per-Target Failure Attribution in #140 (Corrected per `CLOSURE.md`)

| Target | Class | Round 1 (A, B, C, D) | Round 2 (E, F, G) | Primary Failure Mode |
| --- | --- | --- | --- | --- |
| **GT-01** (`theme.py` `row`/`rows` UnboundLocalError) | P1, single-function local | A,B,D: **did not locate** `theme.py`. C: **saw evidence (`theme.py:560-1073`), did not act**. | F: **did not locate** (1 Grep). G: **did not locate** `theme.py:887` (`CLOSURE.md`: read `app.py:6308,6320` but not `theme.py`). E: missed. | Saw-but-missed / incomplete local enclosing-function read. |
| **GT-02** (`panel.py` button reparenting) | P2, UI layout | B,D: **unable to obtain** (SDK offload). A: **saw** 6 reads, **judged wrong** (1 false P1, missed GT-02). C: missed. | *(Out of W1–W4 scope)* | Delivery failure (B/D) + shallow read of large diff (A/C). |
| **GT-03** (`panel.py` `motor_display` KeyError) | P2, cross-module contract | B,D: **unable to obtain** (SDK offload). A,C: missed. | F: **did not locate** (0 calls). G: **saw evidence** (read old `app.py:6520-6525` in W2; W4 `panel.py` segment), **did not act**. E: missed. | Cross-file caller/callee contract not traced end-to-end. |
| **GT-04** (`panel.py` controls stay disabled) | P2, state/lifecycle | B,D: **unable to obtain** (B2 offload; B3 missed). A,C: missed. | F: **did not locate** (0 calls). G: **saw** W4, **did not act**. E: **unable to obtain** (14-turn cap). | Cross-file event-ordering (`on_macro_busy` vs `_finish`) not traced. |
| **GT-05** (`panel.py` blocking modal in queue) | P2, UI-queue contract | B,D: **unable to obtain** (SDK offload). A,C: missed. | *(Out of W1–W4 scope)* | Delivery failure (B/D) + caller `drain_ui_queue` not traced (A/C). |
| **GT-06** (`state.py` lost `CURR 0`) | P2, old-vs-new invariant | A,B,C,D: **did not locate** old `app.py` in `pr.diff`. | E: **saw evidence** (8 old reads), **did not act**. F: **did not locate** (0 calls). G: **did not locate** (`CLOSURE.md` §1: `app.py:4930,5271` outside G's Read spans). | Unanchored old-vs-new comparison; Grep didn't target `CURR 0`. |
| **GT-07** (`assertGreaterEqual` hides GT-05) | P2, test integrity | A: **unable** (503). B,D: **saw inline**, missed. C: **judged wrong** ("legitimate API change"). | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment / standard failure**: treated loosened test as benign. |
| **GT-08** (`ppms_checks.py` patches wrong module) | P2, import/patching | A: **unable** (503). B,C,D: **saw inline**, missed. | E: **unable** (not covered). F: **did not locate** (`app_shell.py`). G: **DETECTED** (traced import to `app_shell.py`). | Effort + cross-file import trace solved it in G. |
| **GT-09** (`SR830` count `>= 3`) | P3, test integrity | A: **unable** (503). B,D: **saw inline**, missed. C: **judged wrong**. | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment failure**: loosened assertion on adjacent `-`/`+` lines. |
| **GT-10** (`hasattr` vacuous guard) | P3, test integrity | A: **unable** (503). B,C,D: **saw inline**, missed. | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment failure**: vacuous conditional guard on adjacent lines. |

---

## 3. Research Questions 2 & 3: Sharpened Option 2 Design (No Production Deployment Yet)

### 3.1 Route Selection
- **Option 0 (Control)**: `#142` merged baseline (`scripts/review.mjs` `buildPrompt` with `baseVersion: true`).
- **Option 1 (Not pursued separately)**: Static generic prompt guidance alone.
- **Option 2 (Priority Candidate — Isolated)**: Deterministic, **symbol- and hunk-grounded** verification questions derived directly from each batch's actual diff, injected only in the archived benchmark harness ([option2-focus.mjs](https://github.com/Jiaze-Li/pr-bot/blob/bd29d99b8db33d7a5941c3d9d7a1611ad9737879/benchmark/review-quality/option2-focus.mjs)).
- **Option 3 (Deferred)**: Call-graph / LLM pre-planner / multi-agent / semantic task scheduler. Reconsider only after a separate capability-diagnosis study demonstrates a need; Option 2's No-Go does not justify a complex scheduler by itself.

### 3.2 How Option 2 Derives Concrete Questions (Avoiding Generic Checklists)
Existing `buildPrompt` already tells the model to trace callers and verify behavior; repeating generic advice adds little value. Instead, `option2-focus.mjs` parses each assigned file's unified diff (`hunks`, `@@` headers, `-`/`+` lines) deterministically (0 LLM calls, 0 AST/graph infra) and emits **symbol-bound questions** (capped at 6 per batch; 0 emitted if no concrete change signal matches):

| Detected Change Signal in Diff | Extracted Anchors | Concrete Verification Question Generated |
| --- | --- | --- |
| **Function / logic migration or modification** (non-test pre-existing file with `-` and `+` lines) | File path + modified function/class names from `@@` / `def` / `function` / `class` | *"In `<file>` (`<symbols>`): compare old (`base-target/<file>` or `-` lines) vs new (`+` lines) for inputs, defaults, side effects, early returns, and exception handling; verify any behavioral delta is authorized."* |
| **Cross-file migration** (newly added file or no `-` lines, sharing non-trivial removed `def`/`class`/`function`/constant symbols with pre-existing PR files) | Target file + shared non-trivial symbols + pre-existing source path(s) | *"In `<file>` (shared symbols: `<symbols>`): check `base-target/<source>` to verify moved/extracted constants, defaults, side effects, and error-handling invariants were not dropped."* |
| **Test assertion / mock / guard change** (test file or `-`/`+` lines with `assert*`, `expect(`, `xfail`) | Test file + test function names + changed assertion/guard tokens | *"In `<test_file>` (`<tests>`; signals: `<tokens>`): check whether the bug/behavior the old assertion originally caught would still fail under the new assertion/mock/guard."* |
| **Interface / export / import / contract change** (changed `export`, `def`/`function` signature, `import`, or payload/dict keys) | File path + exported/modified symbol names | *"In `<file>` (`<symbols>`): Grep `safe-target/` for actual callers/importers (do not stop at re-export facades) and verify argument, key, and return contracts match."* |
| **State / lifecycle / budget / protocol change** (changes to state fields, `running`/`busy`/`finished`, `usage`/`cost`/`budget`, or uppercase protocol strings) | File path + enclosing symbol + matched state/protocol tokens | *"In `<file>` (`<symbols>`; `<tokens>`): trace state transitions, callback/cleanup ordering, and error-recovery paths across callers and handlers."* |
| **Cross-batch related tests** (`otherFiles` contains test files matching assigned source basenames) | Matching test file paths | *"Related changed tests in other batches: `<paths>` — inspect if needed to verify contract or assertion alignment."* |

- **Anti-tunnel-vision rule**: Prompt explicitly states these questions are concrete starting points derived from the diff, *not* an exhaustive checklist; the model must still audit every assigned diff line for other P0–P2 defects.
- **No checklist-as-proof**: `RESULT_SCHEMA`, `coverage.complete`, `coverage.note` (`maxLength: 300`), and `#142` read attribution remain completely unchanged.

### 3.3 Five-Part Task Expression (RQ3)

| Dimension | Expression | Authority / Enforcement |
| --- | --- | --- |
| **Input** | Assigned inline diffs / #142 bounded segments, `safe-target/`, `base-target/`, PR requirements, `otherFiles`, prior blockers | `buildPrompt` + #142 Gateway |
| **Objective** | General PR audit + up to 6 symbol-grounded verification questions derived from the batch's concrete diff | `buildPrompt` + `option2-focus.mjs` |
| **Evidence** | Model-visible Read/inline spans (#142 `read-visibility.mjs`) + concrete code/caller paths in `failure_path` | #142 read attribution |
| **Completion Condition** | All assigned paths/segments covered (`isCovered`), pending P0–P2 blockers verified, honest `complete: false` if evidence is missing | `review-engine.mjs` |
| **Verifiable Result** | Unchanged `RESULT_SCHEMA` / `REVISION_RESULT_SCHEMA` (`summary`, `findings`, `prior_findings`, `coverage`) | `review-contract.mjs` |

---

## 4. Research Questions 4 & 5: CI Boundary, `AGENTS.md`, `#141` & `#142`

- **CI vs LLM boundary**: `pr-bot` never runs target-repo tests or installs toolchains. Deterministic tools/CI own syntax, lint, typecheck, test execution, and #142 delivery/read attribution; LLM static review owns semantic equivalence, cross-module contracts, and test-integrity regressions.
- **`AGENTS.md`, `#141`, `#142` compatibility**: Zero new modes, labels, voting, queues, or multi-agent. `option2-focus.mjs` is a pure function of `(assigned, byPath, otherFiles, baseVersion)` with disjoint `assigned` sets, preserving `#141` `parallelSafe` and `#142` segment/read-visibility semantics. Production `scripts/` remained untouched; the pilot did not justify integration.

---

## 5. Historical Controlled Pilot Design

> Executed once with separate user authorization; the historical gate is not authorization to rerun. The frozen plan and results are preserved for audit.

### 5.1 Experimental Design
- **Arm A (Baseline)**: `#142` merged `buildPrompt` (`baseVersion: true`, `scripts/review.mjs@0204544`).
- **Arm B (Candidate)**: Arm A + `applyOption2Focus` (`benchmark/review-quality/option2-focus.mjs`).
- **Model & Limits**: `DeepSeek High` (`deepseek-v4.1-flash` via OpenCode Go, `effort: 'high'`), `maxTurns: 14`, `maxBudgetUsd: 0.50`, `timeoutMs: 480_000` — identical across Arm A and Arm B.
- **Context**: Identical `#142` inline/segment delivery and read-only `base-target/` mount across both arms.

### 5.2 Frozen Workloads (7 Workloads × 2 Arms = 14 Executions Max)

> **Generalization & Control Caveats:** `D1`–`D4` (`Transport-all`) are a diagnostic set and **must not** be presented as unseen cross-repo generalization. Both unseen defects (`U1`, `U2`) come from `pr-bot#119`, so they are small-scale exploration only (if samples are ever changed, they must be frozen before execution, never cherry-picked post-hoc). `U3` (`pr-bot#137`) is a *candidate* clean control (absence of known defects does not prove defect-freedom; any newly reported P0–P2 must be independently verified on static evidence before classifying as `novel_verified` vs `false_positive`). `UT-02` is anchored on static code & Gemini `generateContent` `Schema` proto contract at `7d0c5b2` (not inferred solely from `#122`/`#123`).

| ID | Repo & Pinned Diff | Type | Ground-Truth Targets (Frozen, Evaluator-Only) |
| --- | --- | --- | --- |
| `D1` | `Transport-all` (`6806f07..702e242`, W1) | Historical Python refactor (`theme.py` + 3 tests) | `GT-01` (P1 `row`/`rows` `UnboundLocalError`) |
| `D2` | `Transport-all` (W2) | Historical Python migration (`state.py`, `macro.py`, controllers) | `GT-06` (P2 lost `CURR 0` in `safe_off_commands`) |
| `D3` | `Transport-all` (W3) | Historical Python test/CI migration | `GT-07`, `GT-08` (P2), `GT-09`, `GT-10` (P3) |
| `D4` | `Transport-all` (W4) | Historical Python bounded segment (`panel.py:36725-37480`) | `GT-03`, `GT-04` (P2 cross-module contract/state) |
| `U1` | `Jiaze-Li/pr-bot` `#119` (`21c594b..7d0c5b2`) | **Unseen** JS bug (`deepseek-provider.mjs`, `provider-common.mjs`) | `UT-01` (P2: `reasoning_tokens` double-counted with `completion_tokens` in cost/budget) |
| `U2` | `Jiaze-Li/pr-bot` `#119` (`21c594b..7d0c5b2`) | **Unseen** JS bug (`gemini-provider.mjs`, `model-provider.mjs`) | `UT-02` (P2: `responseSchema`/`parameters` with `additionalProperties`/`maxItems` violates Gemini `Schema` proto -> HTTP 400) |
| `U3` | `Jiaze-Li/pr-bot` `#137` (`ea9f13a..b20ac49`) | **Candidate Clean Control** (`update-opencode-model.mjs` + test) | 0 known P0–P2; measures false positives / novel findings |

### 5.3 Scoring, Metrics, Cost Budget & Go/No-Go Stop Conditions
- **Archived isolated executor ([pilot-runner.mjs](https://github.com/Jiaze-Li/pr-bot/blob/bd29d99b8db33d7a5941c3d9d7a1611ad9737879/benchmark/review-quality/pilot-runner.mjs))**: Reuses production `loadContext`, `inlineDiffs`, `buildPrompt`, `createProvider`, `ReadOnlyToolGateway`, `base-target/`, `parseBatchOutput`, and `creditedFiles` without modifying `scripts/`. No fallback, no retry, and no writes to target PRs.
- **Separated Quality & Performance Metrics**:
  - Quality: `detected`, `credited_missed`, `not_covered`, `technical_failure`, `novel_verified`, `false_positive`, plus P3 count/validity.
  - Performance (`#141` compatible): `wall_ms`, `api_ms`, `tool_ms`, `turns`, `last_turn_ms`, `last_turn_reasoning_tokens`, `duplicate_reads`, `input_tokens`, `cache_read_input_tokens`, `output_tokens`, `reasoning_tokens`, `cost_usd_nominal`, and `parallel_utilization` (explicitly marked `NOT MEASURED` in this sequential pilot).
- **Blind Scoring**: `exportBlindResults` strips arm labels (`A`/`B`) into `blind-results.json` (with `unblind-key.json` kept separate) before scoring against `pilot-ground-truth.json`.
- **Cost & Stop Rules (Nominal vs Actual Billing Risk)**:
  - Max **14 executions** (7 workloads × 2 arms).
  - `$0.50` is the **per-execution nominal budget cap**; `$3.00/arm` is a **start threshold** (an in-flight call can push an arm up to `$3.50` nominal); `$7.00` (`14 × $0.50`) is a **nominal upper bound**, **NOT a hard provider billing cap** (actual provider billing is opaque to the harness and may exceed nominal estimates).
  - Stop an arm after **2 consecutive infrastructure failures** (`5xx`, timeout, process error) or at `$3.00` cumulative nominal cost per arm.
- **Go/No-Go Gate for Larger Validation**: Expand beyond this pilot **only if** `Arm B` achieves `>= +2` verified P0–P2 detections over `Arm A` (including `>= +1` on unseen `U1`/`U2` or `Transport-all` P0–P2) **without** adding P0–P2 false positives on `U3` and **without** >25% nominal cost/latency regression or higher `not_covered`/`technical_failure` rates. Otherwise stop and reconsider deeper task decomposition.

---

## 6. Joint Optimization of Review Quality & Performance (Follow-Up Roadmap)

Incorporating `#142` production observations (`0204544`, 2-lane run: 348.243 s vs 213.906 s wall time; 16/16 coverage; 0 timeout/429/fallback), we keep **one intervention per experiment** so attribution stays clean:

| Priority | Bottleneck & `#142` Observed Data | Hypothesis / Design Tradeoff | Proposed Minimal Follow-Up (Separate From Option 2 Pilot) |
| --- | --- | --- | --- |
| **P1: Review task organization** | `#140` 0–1/8 recall; `#142` provides `base-target/` & bounded segments | Do **not** assume Option 2 is faster or better; test whether symbol-grounded questions reduce wasted exploration and final-turn re-reasoning | **Completed pilot (`Arm A` vs `Arm B`)** — varied Option 2 prompt only; No-Go |
| **P1: Final API turn long tail** | `#142` two lanes: 348.243 s vs 213.906 s total; **final turn 143.862 s vs 33.147 s**, reasoning tokens **10,227 vs 716** (both `effort: low`; final turn explains ~82% of total latency gap) | End-of-batch synthesis forces re-reading and whole-batch reasoning in the last turn; do **not** lower `effort` or truncate output | **Separate A/B** (after Option 2 pilot): incremental per-file conclusion notes during exploration vs end-of-batch synthesis, isolating task complexity, output tokens, and gateway variance |
| **P2: Task load balancing** | `#142` lanes covered 10 vs 6 files; ~132 s single-lane tail after shorter lane finished (~19% theoretical model-stage reduction under fixed work and ideal split, **not measured**) | Mechanical byte/count splitting can sever behaviorally coupled files; no DAG/scheduler platform | **Separate offline/bounded study**: evaluate cost proxies (diff bytes, required `Read` count, symbol/behavior coupling) while preserving behavioral integrity |
| **P2: Context & Read redundancy** | `#142` cumulative 1,304,785 input tokens, 64.2% cache hit, 561.731 s API vs 0.391 s local tools (`cache hit ratio != latency savings`) | Redundant `Read` calls and repeated context inflate input tokens and turn count, but cannot weaken `#142` model-visible read attribution | **Separate audit**: measure `duplicate_reads` in pilot traces first, then test deduped cursor hints without altering `read-visibility.mjs` credit rules |
| **P3: Higher concurrency** | `#142` confirmed dual-lane overlap (373 s end-to-end; `1.61×` is a fixed-batch scheduling estimate, **not** a strict serial A/B) | 3–4 lanes risk 429/gateway contention without solving final-turn tail | **Deferred** until P1/P2 findings are measured |

---

## 7. Option 2 Pilot Results, Independent Adjudication & Closure

### 7.1 Decision: NO-GO (Do Not Deploy Option 2)
Option 2 **did not meet** the frozen §5.3 Go/No-Go gate (`>= +2` verified P0–P2 detections over Arm A without higher `technical_failure` rate):
- Arm B gained only **+1** frozen P0–P2 target (`GT-08` in `D3`) over Arm A (`0/8` frozen P0–P2 at P0–P2 severity, though Arm A's `U1` matched `UT-01`'s root cause at P3).
- Arm B incurred **1/7 `technical_failure`** (`U1` `malformed` JSON at turn 14) vs **0/7** in Arm A.
- **Conclusion:** Keep production `scripts/review.mjs` unchanged. Do not deploy Option 2 and do not run additional prompt-only experiments.

### 7.2 Reproducibility & Archive
- **Experimental Code HEAD:** `bd29d99b8db33d7a5941c3d9d7a1611ad9737879`
- **Frozen Manifest & Ground Truth:** `benchmark/review-quality/pilot-manifest.json`, `benchmark/review-quality/pilot-ground-truth.json` (unmodified)
- **Model & Limits:** `deepseek-v4.1-flash` (`effort: high`, OpenCode Go), `maxTurns: 14`, `maxBudgetUsd: 0.50`, `timeoutMs: 480000`, `fallback: false`, no retry
- **Pricing Env Vars:** `DEEPSEEK_INPUT_PRICE_PER_MTOK=0.3`, `DEEPSEEK_OUTPUT_PRICE_PER_MTOK=1.2`, `DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK=0.006`
- **Actions Run:** [`46678973343`](https://github.com/Jiaze-Li/pr-bot/actions/runs/46678973343) (`51m50s`, temporary workflow removed in `14fd8d0`)
- **Archive Tag:** [`research/option2-pilot-2026-12-02`](https://github.com/Jiaze-Li/pr-bot/tree/research/option2-pilot-2026-12-02) (`0893c986b3067e456e560502b72900d5a209520a`, records under `benchmark/review-quality/results-option2-pilot/` including `blind-results.json`, `unblind-key.json`, `pilot-results.json`, `adjudication.json`, `preflight-report.json`, and `prompt-diff-*.txt`). The archive contains the candidate, executor, dedicated tests and original task; the diff from `bd29d99` to the archive adds only collected result files. To inspect or reproduce offline, check out the exact experimental HEAD or archive SHA in a separate worktree, then use the archived `pilot-runner.mjs` prepare/preflight commands with the pinned repositories and manifest. No fresh paid calls are authorized. Main retains the frozen manifest and evaluator ground truth unchanged, not an executable Option 2 entry point. The existing #140 benchmark harness is retained.

### 7.3 Aggregate Metrics (Arm A vs Arm B)

| Metric | Arm A (`baseline_142`) | Arm B (`option2_focus`) |
| --- | --- | --- |
| Completed / Planned | **7 / 7** | **6 / 7** (`U1`: `malformed`) |
| Pilot-reported full coverage (D4 caveat in §7.6) | **7 / 7** | **6 / 7** |
| Total Wall Time | 1677.8 s | 1413.2 s |
| Total Turns / Duplicate Reads | 85 turns / 5 duplicate reads | 86 turns / 3 duplicate reads |
| Tokens (in / cached / out / reasoning) | 3,675,829 / 2,745,728 / 113,165 / 96,357 | 3,645,420 / 2,693,120 / 97,318 / 78,877 |
| Nominal Cost (USD) | $0.4313 | $0.4186 |
| Frozen P0–P2 Targets Detected (of 8) | **0 / 8** (root-cause match `UT-01` reported as **P3**) | **1 / 8** (`GT-08` P2) |
| Frozen P0–P2 root causes recognized (regardless of reported severity; of 8) | 1 / 8 (`UT-01`) | 1 / 8 (`GT-08`) |
| Frozen P3 Targets Detected (of 2) | 0 / 2 | **1 / 2** (`GT-10` P3) |
| Novel test-protection regression (adjudicated P2; severity not independently established against all alternative tests) | 0 | **1** (`D3` `test_ppms_run_save_zero.py`) |
| Clean Control `U3` P0–P2 False Positives | **0** | **0** |

### 7.4 Independent Root-Cause Adjudication (Blind IDs Unblinded Post-Scoring)

| Workload (Targets) | Arm A (`baseline_142`) | Arm B (`option2_focus`) |
| --- | --- | --- |
| `D1` (`GT-01` P1) | `BLIND-09`: `credited_missed` (0 findings, 235.8 s) | `BLIND-04`: `credited_missed` (0 findings, 111.8 s) |
| `D2` (`GT-06` P2) | `BLIND-02`: `credited_missed` (0 findings, 266.9 s) | `BLIND-14`: `credited_missed` (0 findings, 238.3 s) |
| `D3` (`GT-07`,`GT-08` P2; `GT-09`,`GT-10` P3) | `BLIND-13`: `credited_missed` all 4 (0 findings, 206.6 s) | `BLIND-08`: **detected `GT-08` (P2)** & **`GT-10` (P3)**; **`novel_verified` P2** (`test_a_stopped_field_scan_says_what_its_field_did` passes `status=expected` directly into `on_scan_finished`, distinct from `GT-07`); `GT-07`/`GT-09` missed (213.6 s) |
| `D4` (`GT-03`,`GT-04` P2) | `BLIND-07`: `reported_covered_missed` both (0 findings, 201.1 s) | `BLIND-12`: `reported_covered_missed` both (0 findings, 176.3 s) |
| `U1` (`UT-01` P2) | `BLIND-03`: **root-cause match `UT-01`**, **severity disagreement** (reported P3 vs frozen P2; 284.9 s) | `BLIND-10`: **`technical_failure`** (`malformed` JSON at turn 14, `0/2` covered, 293.4 s) |
| `U2` (`UT-02` P2) | `BLIND-11`: `credited_missed` (0 findings, 256.4 s) | `BLIND-05`: `credited_missed` (0 findings, 210.0 s) |
| `U3` (clean control) | `BLIND-01`: `clean_pass` (0 P0–P2; 1 valid-tradeoff P3 on orphan-branch tree check, 226.2 s) | `BLIND-06`: `clean_pass` (0 P0–P2; 1 false-positive P3 claiming `?? 'unknown'` misses `null`, 169.8 s) |

### 7.5 Learnings, Open Issues & Next-Stage Research Direction
1. **Observed signal, not a causal guarantee:** Arm B detected `GT-08`, `GT-10`, and a test-protection regression (`BLIND-08`) on `D3` without reported P0–P2 false positives on the candidate clean control. Root-cause recognition of frozen P0–P2 defects was 1/8 in each arm if severity is ignored. Aggregate wall time was 15.8% lower and nominal cost 2.9% lower in B, but A ran entirely before B, there was one run per cell and one B failure. Do not infer stable speedup, quality equivalence or generalization. Full tool-call transcripts and malformed output text were not archived; do not infer the stage of every miss. The novel test regression is established statically; its P2 severity depends on whether alternative tests cover the same behavior.
2. **Unresolved gaps:** Both arms completely missed `D1` (`GT-01` local `UnboundLocalError`), `D2` (`GT-06` cross-file `CURR 0` drop), `D4` (`GT-03`/`GT-04` cross-module contracts), and `U2` (`UT-02` Gemini schema proto violation). Additionally, DeepSeek `high` hit the 13–14 turn ceiling on 12/14 runs and produced a `malformed` final JSON on `BLIND-10`, and misclassified `UT-01`'s severity as P3 in `BLIND-03`.
3. **Next-stage direction:** Prioritize review capability decomposition, not another end-to-end prompt comparison: distinguish task identification, evidence acquisition, behavior reasoning and severity/verdict judgment. Compare raw diff, a neutral falsifiable behavior question, and the same question with sufficient balanced evidence; include correct-behavior controls, avoid answer leakage, score root cause and severity separately, and freeze the plan before any authorized live run. Preserve file coverage separately from semantic verification. Investigate incremental evidence/conclusion formation and final JSON reliability independently of load balancing or concurrency. Use the results to decide whether any task decomposition mechanism or deterministic analysis is worth implementing. Do not extract a generic runner prematurely.

### 7.6 Post-closure review findings (F001 P2, F002 P3)

- **F001 — archived segment double-slicing:** At the frozen execution commit [bd29d99](https://github.com/Jiaze-Li/pr-bot/blob/bd29d99b8db33d7a5941c3d9d7a1611ad9737879/benchmark/review-quality/pilot-runner.mjs), `buildPilotWorkloads` supplies an already-sliced chunk to the focus generator, which attempts to slice again using original-file coordinates. This is a real latent defect for other windows: a nonempty second slice can drop assigned lines or shift focus anchors. For the actual D4 case, the original block starts at 35270 and the assigned inclusive range is 36725–37480 (756 lines). The second-slice start index is 1455; even including the prepended diff header, segment annotation and trailing newline, the chunk has fewer than 1455 lines. Thus `startIdx >= endIdx` and `sliceSegmentText` returns the supplied text unchanged. The [archived D4 prompt difference](https://github.com/Jiaze-Li/pr-bot/blob/0893c986b3067e456e560502b72900d5a209520a/benchmark/review-quality/results-option2-pilot/prompt-diff-D4.txt) records the four actual questions. This specific run is not affected by loss from the second slice; no claim is made that the helper is correct in general. The affected runner and focus generator are absent from the final PR and main; do not restore or silently alter the historical artifact. If reused later, normalize the segment coordinate contract and test nonempty shifted-window cases as well as the fallback case before live execution.
- **F002 — D4 coverage measurement limitation:** The experimental runner inlines the segment but the production prompt still describes a required tool Read. Unlike production, the pilot passes an empty `needsRead` map to `creditedFiles`, so D4's reported coverage does not establish that the required Read spans were delivered. Both arms report complete coverage for D4 and neither reports a finding; the preserved records do not establish production-equivalent verified segment coverage. Treat D4 as reported-covered with verification unknown, not a demonstrated #142 Read-credit success. The other recorded coverage counts are unchanged. Both arms used the same delivery and credit policy, but that does not establish equivalent actual reading or semantic assessment. Excluding D4 from verified coverage gives six other covered workloads for A and five for B (of six non-D4 workloads); the two D4 target misses remain misses in the original intention-to-test denominator. No-Go remains unchanged: only +1 severity-correct frozen detection and one additional technical failure, even without using coverage as a decision criterion. Reuse requires matching inline/Read requirements to the actual delivery and preserving evidence records. No rerun, target reclassification, or archive mutation was performed.

The two findings are retained as research limitations, not production defects: their implementation path was removed from the final deliverable. The archive preserves the exact experiment, including its limitations.
