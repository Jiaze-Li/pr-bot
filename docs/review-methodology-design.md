# Review Methodology & Task Decomposition: Design & Verification Plan

> **Status:** Research & verification design for PR #143 (baseline `main@959bb51`, incl. #139, #140, #141).
> **Scope:** Design, trade-offs, and bounded benchmark plan only. **No production code, production config, or paid model calls are included or authorized here.** Implementation depends on [#142](https://github.com/Jiaze-Li/pr-bot/pull/142) landing first and explicit user approval.

---

## 1. Epistemic Basis: Verified Facts, Inferences, and Hypotheses

| Category | Statement | Evidence Source |
| --- | --- | --- |
| **Verified Fact** | Across 36 executions in #140 (24 Round 1 + 12 Round 2 on `Transport-all`), recall on frozen targets was **0/10** in Round 1 (A–D) and **0/8** (E), **0/8** (F), **1/8** (G, GT-08 only) in Round 2. | `benchmark/review-quality/RESULTS.md`, `RESULTS-ROUND2.md`, `CLOSURE.md` |
| **Verified Fact** | Round 1 Sonnet B2 (`panel.py`, 213 KB) failed coverage because SDK offloaded 56–74 KB Read results to inaccessible files while Gateway logged 100% delivery on D/B2 (`74,207 B`) and 2 of ~4 chunks on B/B2 (`56,408 B`); cost was ~10% of $0.50 cap and 4–5 of 14 turns. | `benchmark/review-quality/FOLLOWUP.md` §B |
| **Verified Fact** | Production `planBatches` (`scripts/review-engine.mjs:422`) packs by `filePriority` (`tests/`=0, code=1) and `targetBytes: 70_000`; `readChunkBytes: 200_000` only segments >2 MB diffs at `maxTurns=14`. | `scripts/review-engine.mjs:12-20, 422-452`; `scripts/review-shards.mjs:138-143` |
| **Verified Fact** | `CLOSURE.md` §1 corrected `RESULTS-ROUND2.md`: in Round 2 W2, Sonnet High (G) did **not** read `app.py:4930, 5271` (GT-06 `CURR 0`), whereas G **did** read `app.py:6308, 6320` (GT-01) and `app.py:6520-6525` (GT-03) and still did not act. | `benchmark/review-quality/CLOSURE.md` §1 |
| **Verified Fact** | `CLOSURE.md` §2 showed `maxTurns=14` did not bind Claude (`num_turns` 15–26 in G) while `explorationTurnLimit=14` bound DeepSeek (E) every run; E vs F/G is not an equal-budget comparison. | `benchmark/review-quality/CLOSURE.md` §2 |
| **Verified Fact** | Even with adjacent `-`/`+` lines in inline diffs (GT-07, GT-09, GT-10), all credited arms missed them in R1 and R2; C/B5 and E/W3 explicitly named loosened assertions and judged them acceptable/"cosmetic". | `FOLLOWUP.md` §C; `RESULTS-ROUND2.md` |
| **Inference** | File-and-byte batching without behavioral verification targets lets low-effort runs skim hunks (`complete: true` in 2–4 turns, 0 tool calls in 2/4 R2 F runs) and separates tests (`filePriority=0`) from the code they protect. | `RESULTS-ROUND2.md`; `scripts/review-shards.mjs:138-143` |
| **Inference** | Providing `base-version/` and inline chunks (#142 scope) is **necessary** for answerability (eliminates R1 B2 offload and 588 KB deletion-block blindness) but **insufficient** alone: G had `base-version/` and still scored 1/8. | `RESULTS-ROUND2.md` §4–5; `CLOSURE.md` §3 |
| **Hypothesis** | Adding deterministic, behavior-oriented verification lenses and per-batch verification questions (without new infra or modes) will raise P0–P2 recall on refactors, cross-module contracts, and test-integrity regressions more reliably than prompt-free freedom, without increasing false positives. | Untested; to be evaluated by §6–§7 |

---

## 2. Research Question 1: Storage Units, Changed Behaviors, Verifiable Propositions & #140 Failure Analysis

### 2.1 Three Distinct Concepts
1. **Code Storage Unit (`file` / `diff` / `hunk` / `segment`)**: The physical Git/diff chunk that `planBatches` packs (`<= 10` files, `<= 70_000` bytes). A storage unit is an *input delivery boundary*, not a semantic unit of correctness.
2. **Changed Behavior (有意义的变更行为)**: An observable state transition, invariant, SCPI/external side effect, UI/queue contract, or test protection semantic altered by the PR. One behavior may live in a single hunk (GT-01 loop variable), span a deleted monolith and a new module (GT-06 `safe_off_commands`), or cross 3 files (GT-03: `runner.py` -> `panel.py` -> `state.py`).
3. **Verifiable Proposition (需要验证的命题)**: A falsifiable question about a changed behavior, e.g., *"Does `_apply_ppms_environment_readback` accept the one-key `{"motor_display": ...}` dict sent by `runner.py`?"* or *"Does the migrated test still fail if deferred `after(0, ...)` is replaced by a synchronous modal dialog?"*

### 2.2 Why Current Batching Misses Defects
- **Context fragmentation**: `filePriority` (`review-shards.mjs:138-143`) assigns `0` to `tests/` and `1` to source files, pushing changed tests into separate, later batches (e.g. B5 isolated from B2/B3).
- **Coverage-without-proposition incentive**: `buildPrompt` (`review.mjs:271, 292`) requires `coverage.reviewedPaths` per assigned file. With no per-behavior proposition to falsify, a model can satisfy the schema in 2–4 turns by reading only the inline diff.
- **Unanchored old behavior**: In refactors, old code sits in a 588 KB deletion block (`app.py`) far from new modules, so models inspect new code locally without checking what invariant was dropped.

### 2.3 Per-Target Failure Attribution in #140 (Corrected per `CLOSURE.md`)

| Target | Class | Round 1 (A, B, C, D) | Round 2 (E, F, G) | Primary Failure Mode |
| --- | --- | --- | --- | --- |
| **GT-01** (`theme.py` `row`/`rows` UnboundLocalError) | P1, single-function local | A,B,D: **did not locate** `theme.py` (inline diff only). C: **saw evidence (`theme.py:560-1073`), did not act**. | F: **did not locate** (1 Grep). G: **did not locate** `theme.py:887` (`CLOSURE.md`: read `app.py:6308,6320` but not `theme.py`). E: missed. | Saw-but-missed / incomplete local enclosing-function read. |
| **GT-02** (`panel.py` button reparenting) | P2, UI layout | B,D: **unable to obtain** (SDK offload). A: **saw** 6 reads, **judged wrong** (emitted 1 false P1, missed GT-02). C: missed. | *(Out of W1–W4 scope)* | Delivery failure (B/D) + shallow read of large diff (A/C). |
| **GT-03** (`panel.py` `motor_display` KeyError) | P2, cross-module contract | B,D: **unable to obtain** (SDK offload). A,C: missed. | F: **did not locate** (0 calls). G: **saw evidence** (read old `app.py:6520-6525` in W2; W4 `panel.py` segment), **did not act**. E: missed. | Cross-file caller/callee contract not traced end-to-end. |
| **GT-04** (`panel.py` controls stay disabled) | P2, state/lifecycle | B,D: **unable to obtain** (B2 offload; B3 missed). A,C: missed. | F: **did not locate** (0 calls). G: **saw** W4, **did not act**. E: **unable to obtain** (14-turn cap). | Cross-file event-ordering (`on_macro_busy` vs `_finish`) not traced. |
| **GT-05** (`panel.py` blocking modal in queue) | P2, UI-queue contract | B,D: **unable to obtain** (SDK offload). A,C: missed. | *(Out of W1–W4 scope)* | Delivery failure (B/D) + caller `drain_ui_queue` not traced (A/C). |
| **GT-06** (`state.py` lost `CURR 0`) | P2, old-vs-new invariant | A,B,C,D: **did not locate** old `app.py` in `pr.diff`. | E: **saw evidence** (8 old reads), **did not act**. F: **did not locate** (0 calls). G: **did not locate** (`CLOSURE.md` §1: `app.py:4930,5271` outside G's Read spans). | Unanchored old-vs-new comparison; Grep didn't target `CURR 0`. |
| **GT-07** (`assertGreaterEqual` hides GT-05) | P2, test integrity | A: **unable** (503). B,D: **saw inline**, missed. C: **judged wrong** ("legitimate API change"). | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment / standard failure**: treated loosened test as benign. |
| **GT-08** (`ppms_checks.py` patches wrong module) | P2, import/patching | A: **unable** (503). B,C,D: **saw inline**, missed. | E: **unable** (not covered). F: **did not locate** (`app_shell.py`). G: **DETECTED** (traced import to `app_shell.py`). | Effort + cross-file import trace solved it in G. |
| **GT-09** (`SR830` count `>= 3`) | P3, test integrity | A: **unable** (503). B,D: **saw inline**, missed. C: **judged wrong**. | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment failure**: loosened assertion on adjacent `-`/`+` lines. |
| **GT-10** (`hasattr` vacuous guard) | P3, test integrity | A: **unable** (503). B,C,D: **saw inline**, missed. | E: **judged wrong** ("cosmetic"). F,G: **saw inline**, missed. | **Judgment failure**: vacuous conditional guard on adjacent lines. |

### 2.4 Why Behavior-Oriented Objectives Help—and How They Can Fail
- **Where they help**: Directly target *did-not-locate* (prompting old-vs-new lookup in `base-version/` for refactors, consumer grep for facade/module edits) and *judged-wrong on test integrity* (explicitly framing loosened assertions and vacuous `hasattr` guards as reportable P0–P2 when they hide behavior).
- **How they can still fail**:
  1. *Attention / local reasoning failures*: Even with GT-01's `row`/`rows` bug in the inline diff, C/B1 read lines 560–1073 and still missed it. Prompting alone cannot guarantee bug spotting.
  2. *Checklist tunnel vision*: If the model treats verification lenses as an exhaustive list, it may verify those items and skip auditing unexpected bugs elsewhere in the diff.
  3. *Turn/budget exhaustion*: Asking for deeper tracing on turn-capped loops (like DeepSeek at 14 turns) can cause unfinished batches (`not_covered`).
  4. *False positives*: Flagging every old-vs-new difference as a regression without checking whether the PR requirements authorized the change.

---

## 3. Research Questions 2 & 3: Candidate Designs, Trade-offs & Expression

### 3.1 Options Compared

| Option | Mechanism | New Infra / Schema? | Compatibility with #141 & #142 | Expected Edit Boundary |
| --- | --- | --- | --- | --- |
| **Baseline (Option 0)** | Current `buildPrompt` + #142 reliable inputs/reads/`base-version/` | None | Native | None (control) |
| **Option 1: Zero-Infra Prompt Lenses** | Add concise, non-prescriptive verification lenses (refactor, feature, bug-fix, test-integrity, consumer-trace) + anti-tunnel-vision rule to `buildPrompt` | None | 100% compatible; `parallelSafe` unchanged | `scripts/review.mjs` (`buildPrompt`, ~25–40 lines) |
| **Option 2: Minimal Behavior-Oriented Focus (Recommended)** | Option 1 + deterministic per-batch **Verification Focus** (2–4 concrete questions derived from diff signals + related changed test paths) | None (pure helper, no LLM planner, no graph, no contract change) | 100% compatible; pure function of `(assigned, chunks, scopeFiles)` preserves #141 `parallelSafe` & #142 coverage | `scripts/review.mjs` (`buildPrompt`) + `scripts/review-planning.mjs` (~80–150 lines total) + unit tests |
| **Option 3: Rejected — Graph / Multi-Agent Decomposition** | Call-graph/AST behavior-unit extraction, LLM pre-planner, or specialized sub-agents | High (new planner, state, orchestration) | Violates `AGENTS.md` (single entry/executor/state) & conflicts with #141 file-based `busyFiles()` | Rejected |

### 3.2 How Option 2 Works & Five-Part Task Expression

1. **Deterministic Task Generation ($0, no LLM planner)**:
   - `planBatches` continues to own batching (`maxFiles`, `targetBytes`, #142 adaptive segments).
   - Option 1's general **feature** (requirements vs actual reachable behavior & edge guards) and **bug-fix** (root cause & sibling regressions) lenses remain active in `buildPrompt`.
   - On top of those, a small pure helper inspects the assigned diff chunks and `scopeFiles` (no LLM call, no AST parser) to emit 2–4 concrete **Verification Focus** questions:
     - *Refactor / move signal* (substantial deletions + additions or `base-version/` present): *"Compare old (`base-version/` or deletion diff) vs new observable behavior: defaults, ordering, guards, state transitions, external/SCPI commands."*
     - *Test / CI signal* (`tests/` or `assert*` / mock changes): *"Check whether modified/removed assertions still fail if the protected behavior breaks; flag loosened bounds or vacuous guards."*
     - *Interface / export / facade signal* (changed signatures, exports, or imports): *"Grep `safe-target/` for real callers/importers (do not stop at re-export facades) and verify argument/return contracts."*
     - *Cross-batch test awareness*: list matching changed test files from `otherFiles` as context hints so production batches know which tests were also touched.

2. **Five-Part Task Expression (RQ3)**:

   | Dimension | How Option 2 Expresses It | Authority / Enforcement |
   | --- | --- | --- |
   | **Input** | Assigned inline diffs / #142 bounded segments, `safe-target/`, `base-version/`, PR requirements, `otherFiles` (incl. related changed tests), prior blockers | `buildPrompt` + #142 Gateway |
   | **Objective** | General PR audit + deterministic per-batch **Verification Focus** questions (minimum angles, not an exhaustive checklist) | `buildPrompt` + `review-planning.mjs` helper |
   | **Evidence** | Model-visible Read/inline spans (#142) + concrete code/caller paths cited in `failure_path` / `prior_findings[].evidence` | #142 read attribution (never self-reported) |
   | **Completion Condition** | All assigned paths covered (`isCovered`), pending P0–P2 blockers verified, no unassessed material risk; honest `complete: false` if evidence is missing | `review-engine.mjs` (`applyBatch`, `isCovered`) |
   | **Verifiable Result** | Existing `RESULT_SCHEMA` / `REVISION_RESULT_SCHEMA` (`summary`, `findings` with `P0–P2` blocking / `P3` optional, `prior_findings`, `coverage`) | `review-contract.mjs` (unchanged; `coverage.note` stays `maxLength: 300`, observational only, with no new `checked_angles` coupling) |

3. **Cross-file checking & convergence at minimum cost**:
   - Cross-file tracing uses existing `Read`/`Grep` on `safe-target/` and `base-version/` (#142), bounded by `maxTurns` and `maxBudgetUsd`.
   - No checklist-as-proof: no self-reported "all behaviors checked" boolean is added, and `docs/review-contract.md` / `tests/fixtures/review-contract.json` remain unchanged.
   - Estimated overhead: ~150–300 input tokens per batch (<1% of typical 30k–100k input); $0 extra model calls.

---

## 4. Research Question 4: Deterministic Tools / CI vs. LLM Review Boundary

- **Deterministic tools / CI own**: syntax, typechecking, linting, unit/integration test execution, diff-delivery/truncation/path-attribution (#142), and secret/dependency scanning. `pr-bot` never executes target-repo tests or becomes a CI runner.
- **LLM static review owns**: semantic equivalence (old vs new), requirement-to-implementation alignment, cross-module contract mismatches (GT-03, GT-04, GT-08), test-integrity regressions (GT-07, GT-09, GT-10), and subtle state/lifecycle bugs (GT-01, GT-02, GT-05, GT-06).
- **Using existing CI results**: If PR check-run status is surfaced as read-only metadata, a failing CI check is context (avoiding duplicate noise), never proof of correctness when CI passes (GT-08 showed CI passed *because* the CI check patched the wrong module).

---

## 5. Research Question 5: `AGENTS.md` & `#141` / `#142` Compatibility

- **`AGENTS.md` compliance**: Keeps one entry, one executor, one authoritative state comment (`docs/review-contract.md`), no multi-agent, no model voting, no mode flags/labels, no queue/graph scheduler, no mandatory plan docs.
- **`#141` (#141 parallel review)**: Prompt/focus generation is a pure function of `(assigned, chunks, scopeFiles)` with disjoint `assigned` sets, preserving `slots <= 2`, `parallelSafe`, and serial state merge.
- **`#142` (#142 evidence & context integrity)**: Relies on #142 for bounded inline/segment delivery, model-visible read attribution, `base-version/` read-only access, and execution diagnostics (`resolved_model`, `effort`, `num_turns`). **#142 must merge before any methodology benchmark** so delivery defects are not confounded with methodology effects.

---

## 6. Fair Multi-Case Benchmark Design (Fixing #140 Flaws)

### 6.1 Corrections to #140's Methodology
1. **Multi-case, multi-repo suite**: Retain `Transport-all` (`6806f07..702e242`) **only as a diagnostic set** (never as the sole pass/fail gate, preventing overfitting). Add 3 unseen historical cases across different repos/languages/change types, bounded to `planBatches` limits:
   - *Case B (Bug fix + regression risk)*: historical bug-fix PR with a verified root-cause/sibling defect + 1 clean batch.
   - *Case C (Feature + interface/consumer change)*: historical PR with a verified cross-file contract/edge-guard defect + normal files.
   - *Case D (Clean Controls)*: 1–2 verified clean PRs/batches (0 known P0–P2) to measure false positives.
   - **Independent ground-truth verification**: Before Phase 0, freeze each case's `base_sha..head_sha`, PR requirements, `ground-truth.json`, and `leak_terms` via direct static code/call-path inspection; historical PR review comments may be used only as a lead list, never as ground truth (matching `benchmark/review-quality/ground-truth.json`). Strip all evaluator files from `safe-target/` and `.review-context/`.
2. **Controlled arm comparisons & replication (`CLOSURE.md` §2)**:
   - Primary comparison holds provider, model, `effort`, `maxTurns`, `maxBudgetUsd`, and #142 visible context **identical** across arms (e.g., `claude` `sonnet` at `high` effort: `Arm 0` Baseline vs `Arm 1` Option 1 vs `Arm 2` Option 2). Cross-provider runs (`deepseek` `high`) are reported separately and never conflated as equal turn budgets; record both `configured_max_turns` and `actual_num_turns`.
   - **Addressing single-pass limitation**: Phase 1 runs 1 pass per cell as a bounded pilot; Phase 2 allocates **`N >= 2` independent passes** per decisive unseen defect/clean workload within its 36-call cap and reports pass-level detection counts and variance rather than treating a single pass as a rate.
3. **Pre-flight consistency & leak isolation (#140 P3)**:
   - Deterministic offline test verifies every arm/batch prompt matches its manifest spec and contains zero leaked `ground-truth` / `leak_terms`.
4. **Blind adjudication & separated metrics**:
   - Strip arm/model/prompt identifiers from outputs before scoring against root-cause criteria.
   - Distinguish **visibility** (`visible_reads` / inline), **coverage credit**, **technical failure** (`5xx`/schema/`not_covered`), and **correctness**.
   - Report both **end-to-end recall** (counting `not_covered`/`technical_failure` as misses) and **inspectable recall** (conditioned on credited runs), alongside P3 count/validity, P0–P2 false positives (especially on Clean Controls), `not_covered` / `technical_failure` rates, wall time, model calls, turns, and nominal USD cost.

### 6.2 Meaningful Acceptance Thresholds (Anti-Overfitting)
Option 2 (or Option 1) is justified for production **only if** on **unseen (non-diagnostic) cases**:
- P0–P2 end-to-end recall improves by **`>= +2` verified P0–P2 detections** over Baseline across the unseen defect cases, **AND**
- P0–P2 false positives on Clean Controls do not exceed Baseline (and remain `<= 1` across clean controls), **AND**
- Nominal cost / wall-time increase is `<= 25%` with no rise in `technical_failure` / `not_covered` rate.
- Tool-call counts, coverage %, and model self-assessments are **never** used as quality pass criteria.

---

## 7. Bounded Reproducible Verification Plan (Requires Separate Authorization)

> **Not authorized to run now.** Execute only after: (1) user approves design route, (2) #142 merges and baseline updates, (3) user explicitly authorizes the live-call budget and approval phrase.

- **Phase 0 (Offline, $0)**: Freeze unseen case manifests/ground-truth, run leak-isolation tests, prompt-arm consistency tests, and fake-runner dry runs using the existing `benchmark/review-quality/` harness.
- **Phase 1 (Bounded Pilot, 1 pass/cell)**: 3 workload groups (Diagnostic W1–W4 + 1 unseen defect case + 1 unseen clean control = ~8 workloads total) × 2 arms (`Arm 0` Baseline vs `Arm 2` Option 2 on `sonnet` `high`) = **max 16 model calls**, hard ceiling **$8.00 USD** nominal ($0.50/call cap), stop at 2 consecutive infra failures per arm or `$6.00` cumulative start threshold across all Phase 1 runs (leaving `$2.00` headroom below the `$8.00` ceiling).
  - **Phase 1 -> Phase 2 Go/No-Go Gate**: Advance to Phase 2 only if `Arm 2` achieves `>= +1` verified P0–P2 detection over `Arm 0` on defect workloads without increasing Clean Control P0–P2 false positives, without exceeding `+25%` nominal cost or wall time, and without higher `not_covered`/`technical_failure` rates. Otherwise stop after Phase 1.
- **Phase 2 (Multi-Pass Confirmation, gated on Phase 1 Go)**: Unseen defect + clean workloads × 2 arms (`Arm 0` vs `Arm 2`) with **`N >= 2` independent passes per workload** (e.g., 6–9 unseen workloads × 2 arms × 2–3 passes), **max 36 model calls**, hard ceiling **$18.00 USD** nominal (requires explicit approval).
- **Archive policy**: Raw transcripts/outputs go to an independent archive branch/artifact; `main` retains only frozen manifests/hashes, reproducible scripts, and concise conclusions.
