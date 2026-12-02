# Review Capability Decomposition: Diagnostic Design and Closure

> **Status: CLOSED. No-Go / unclear signal; no task decomposition is deployed and no further proposition/evidence experiment of this kind is planned.** This is not proof that missed defects are unfixable, that evidence organisation is worthless, or that model strength does not matter. Production `scripts/`, configuration, result contract and workflows are unchanged (verified against `main@6d05305`).
>
> The executed runner `diagnose.mjs`, its dedicated test, the task statement and the complete run records are retained in the [pinned archive `c7d1e33`](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition) (tag [`research/capability-pilot-2026-12-02`](https://github.com/Jiaze-Li/pr-bot/tree/research/capability-pilot-2026-12-02)); they are deliberately not carried on main. Main retains only this research document. The exact frozen inputs ([manifest](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/frozen.json), [evaluator ground truth](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/ground-truth.json), [requirements](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/requirements)) were verified identical before removing their redundant main copies. The next-stage comparison (§10) can reuse these pinned files without restoring the old harness. Earlier evidence: [#140](../benchmark/review-quality/CLOSURE.md), [#143](review-methodology-design.md).
>
> Sections 1-8 are the pre-run design as it was frozen; §9 is the closure. Paths in §2.4 and §6-§7 that name `diagnose.mjs` or the test refer to the archive.

## 9. Closure (executed once, 15 of 15 executions)

**Run.** [Actions run 46785693860](https://github.com/Jiaze-Li/pr-bot/actions/runs/46785693860) (Artifact 15560923611), experiment code `d6070a8`, temporary workflow `cf58899` (removed in `dfb6a30`), `deepseek-v4.1-flash`, effort high, no fallback or retry, 5 workloads x 3 arms, known nominal cost 0.826 USD, no early stop. Complete raw records, blind export and key, original independent scoring, Actions log and provenance SHAs: [`results-run-46785693860`](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/results-run-46785693860). The scoring was done by a reader that did not see the unblind key; the frozen ground truth was not changed after the run.

| | A baseline | B + propositions | C + propositions + evidence |
| --- | --- | --- | --- |
| Root cause identified (of 4 defect targets) | 1 (W3) | 1 (W4) | 1 (W2) |
| Correct severity among those | 1 | 1 | 0 (W2-C reported P1, frozen P2) |
| Technical failure (malformed, no parse) | 1 (W4) | 0 | 2 (W3, W4) |
| Verified false positive on the 6 correct-behavior controls | 0 | 0 | 0 |

Counts are one execution per cell: a difference of one target is not a signal and none of these is a rate. W5 (candidate clean control) produced no finding in any arm.

**What the records support.**
- Across #140, #143 and #144 the shared misses stay at 0-1 of 4-8 targets whatever was varied (model, effort, old-code access, propositions, evidence). This sample consists of **known missed defects**, chosen because they were missed; it is a selected diagnostic set and must not be read as recall or precision on ordinary PRs, which this work did not measure.
- W1 (local variable error): the model said the behavior holds in B and C although the proposition named it and the old and new code were in the prompt (C inline pack). This is evidence of a reasoning or attention failure on that sample, not evidence of a capability ceiling.
- W2: C found that the new 6221 safe-off tuple lost `CURR 0` but rated it P1 (frozen P2). B answered UNDETERMINED, noting that the old-side file could not be searched; A reported nothing.
- W3: found only by A (P2, wrong module patched); B reported an unrelated P3 and its partial coverage left W3-P1 unreported; C failed to deliver.
- W4: the severity-sensitive case was found at the frozen severity only in B (P2); A and C failed to deliver.
- C's two delivery failures limit the overall comparison: C's result cannot be read as "evidence does not help".

**Failure records (facts only).** W3-C: the schema validator rejected `$.findings[0].failure_path_note is not allowed` (extra field), final turn HTTP 200, `finish_reason` stop, no format repair. W4-A and W4-C: format repair ran and failed `$.findings[0].failure_path is longer than 600`, repair turn HTTP 200, `finish_reason` stop. These two prompts (29.9 KB and 35.7 KB) are among the shortest in the set, and W4-B ran format repair and succeeded, so initial prompt length alone does not explain the failures. Whether the rejected outputs contained valid findings was not inspected and is not assumed. Structured-result delivery reliability is a separate engineering problem and is not addressed here.

**Limits.** One model and effort, one run per cell, historical known-miss cases (W1-W4 also served #143), oracle-assisted B/C, incomplete coverage reports in W3-B and W2-C (partial findings were still scored), no rate or ranking, no claim about automatic proposition or evidence generation.

**Not done and not decided.** No production change, no new paid call, no new framework.

## 10. Next stage (separate candidate study, not part of this PR)

1. Survey Codex's official native review, public technical work and tool/execution mechanisms, and design a minimal external comparison on the same historical samples; only then decide whether to compare stronger models and native review frameworks. Static or dynamic verification stays an optional route; a Codex failure is not a reason to lower the standard.
2. Structured-result delivery reliability (malformed output, over-long fields, extra fields) is its own engineering task.
3. Retrospective value of real PR reviews (what the bot's findings and silences were worth) is a separate product question and does not replace the missed-defect study.

## 1. What this study decides

#140 and #143 found the same misses again and again (frozen P0–P2 root causes: 1/8 in every arm of #143, severity 0/8 versus 1/8). They did not show **where** the failure sits. This pilot separates four capabilities and reports which one, if any, is worth building something for:

| Capability | Question | Observable (no hidden reasoning needed) |
| --- | --- | --- |
| Task identification | Does the reviewer pick the right behavior to verify? | Does the finding/summary address the behavior (A); does the summary give a verdict for the proposition (B/C) |
| Evidence acquisition | Does it locate and read the decisive old/new code, caller or contract? | Read spans and Grep patterns in the tool log versus the frozen decisive lines (A/B); for C, evidence is inline so delivery is certain |
| Behavior reasoning | Given target and evidence, does it reach the right verdict and mechanism? | Verdict line + root-cause statement, judged blind against the frozen root cause |
| Verdict and delivery | Is severity right, and does the result arrive parsed, covered and complete? | Reported severity versus frozen severity (scored **separately** from root cause); parse/coverage/technical failure |

Everything is a diagnostic of *this* model on *this* sample. It is not a proof of cause, and it never turns into a production mode (AGENTS.md: no modes, no plugin layer, no scheduler).

## 2. Design

### 2.1 Arms (one intervention each, everything else identical)

| Arm | Input | Difference from the previous arm |
| --- | --- | --- |
| A | Production prompt of `main@6d05305` (`buildPrompt`, `baseVersion: true`, inline diffs, `base-target/`, same tools, same schema) | none: end-to-end baseline |
| B | A + a **proposition block**: neutral, falsifiable questions about specific behaviors; no answers, no defect lines, no severity | adds *the target of verification* |
| C | B + an **evidence block**: line-numbered excerpts of the pinned old and new code, callers/callees and tests, hashed and inline | adds *sufficient evidence* |

B and C are **oracle assistance** (a human wrote the propositions and chose the evidence). They show what a good task and good evidence could buy; they say nothing about whether a task or an evidence pack can be produced automatically.

Same for all arms: `deepseek-v4.1-flash`, effort `high` (as the #143 pilot, for comparability), 14 turns, 480 s, nominal cap 0.50 USD per execution, no fallback, no retry, same result schema, same coverage rules. Boundaries in the prompt are fixed per workload instead of random UUIDs so that prompts are hashable; this does not change their role.

**Deliberate differences, stated rather than hidden.** (1) B/C ask for one verdict line per proposition in the existing `summary` field (`<ID> HOLDS|VIOLATED|UNDETERMINED - file:line`); violated propositions must still be reported as ordinary findings with the ordinary severity standard. A has no such lines, so "identified" is judged differently in A than in B/C and must not be compared one-to-one. (2) Prompts grow by 1.2–1.4 KB (B) and 7.6–8.4 KB (C) on 27–79 KB, so attention dilution is a confounder of C versus B.

### 2.2 Sample (5 workloads x 3 arms = 15 executions)

Selected from known misses and #143 workloads, each a single production batch delivered inline (coverage source `inline_diff`; no Read dependence). Every defect workload carries a **target proposition and a matched correct-behavior control** in the same diff, so a "violated" verdict has to be earned; W5 is a real clean control.

| Workload | Case (pinned) | Type | Target proposition (expected) | Matched control (expected) |
| --- | --- | --- | --- | --- |
| W1 | Transport-all `6806f07..702e242`, theme + 3 tests | local variable error (P1) | W1-P1 VIOLATED | W1-P2 HOLDS (x-range chain, AST-identical to old) |
| W2 | same, state/macro/controllers/planning | migration behavior invariant (P2) | W2-P1 VIOLATED | W2-P2 HOLDS (`validate_ppms_transport_scan_settings`, AST-identical to old) |
| W3 | same, tests + CI check | cross-module contract (P2) | W3-P1 VIOLATED | W3-P2 HOLDS (replaced panel check keeps its failure conditions) |
| W4 | pr-bot#119 `21c594b..7d0c5b2`, DeepSeek provider cost accounting | root cause vs **severity** (P2; a #143 baseline run found the cause but rated it P3) | W4-P1 VIOLATED | W4-P2 HOLDS (cached input priced separately) |
| W5 | pr-bot#137 `ea9f13a..b20ac49`, model-upgrade updater | candidate clean control | W5-P1 HOLDS | W5-P2 HOLDS |

Frozen files (in the pinned archive): [`frozen.json`](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/frozen.json) (cases and hashes, propositions, evidence coordinates with per-slice SHA-256, order, limits), [`ground-truth.json`](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/ground-truth.json) (evaluator-only: expected verdict, root cause, severity, decisive lines, leak terms, scoring), [`requirements/`](https://github.com/Jiaze-Li/pr-bot/tree/c7d1e338ab6e0dcedba5a8037bce853394eefbb8/benchmark/capability-decomposition/requirements) (the pinned PR requirement text). Execution order is a rotation of arms per workload (not A-first everywhere) to avoid a single systematic order effect; each cell runs once.

Honest limits of the sample: these are historical, known-miss cases, so this is a **diagnostic set** and not generalization evidence; W1–W4 were all part of #143's pilot, so none is unseen for the model's operator, and W4 may be the only one outside the original method design; W5 is a candidate clean control (absence of known defects does not prove defect-freedom; any P0–P2 on it is verified statically before it is called `novel_verified` or `false_positive`). **Excluded on purpose:** the panel segment (D4: `GT-03`/`GT-04`) because #143 could not show verified Read coverage for it (F001/F002), and test-protection cases (`GT-07`/`GT-09`/`GT-10`) to stay inside 4–6 workloads; cross-module lifecycle and test-protection are therefore **not** covered by this pilot and are listed as follow-up candidates, not conclusions.

### 2.3 Evidence packs (arm C)

Each slice is a coordinate `(case, base|head, path, from, to)` materialized from the pinned revision, line-numbered, hashed, and delivered inline between a fixed `EVD-<hash>` boundary labelled only with a neutral role (`changed-code`, `previous-code`, `caller`, `callee`, `previous-callee`, `test`, `module-exports`). Per workload the pack holds 3.1–7.0 KB and contains old code, new code and the real caller/callee or fixture that bears on the proposition. Supporting and refuting material are not labelled. The pack is **not** exhaustive and the model keeps Read/Grep. For W1 the pack includes the tests that exercise the function and show whether the failing branch is exercised; for W3 the module facade and the consumer module, so the wrong-module-patch question is answerable from the pack alone.

Sufficiency is checked mechanically (the frozen decisive text of each target and control is present in the slices attached to that proposition) but readability was **not** tested with a model; if C fails, "evidence inadequate" is one of the live explanations (§4).

### 2.4 Minimal observation per execution

Saved per execution (not the model's private reasoning): the exact prompt and hash, structured result (summary with verdict lines, findings, coverage), **every tool call with its inputs** (Read file/from/to, Grep/Glob patterns, status) from the gateway log, resolved model/requested effort, turns, per-turn timing and final-turn duration and reasoning tokens where the provider reports them, nominal cost (`null` when unknown, never 0), duplicate reads, parse/error kind. Raw records go to a separate **blind export for root cause and severity only** (findings alone, order random per export, proposition ids redacted, key stored apart; the summary and tool log are left out because they identify B/C). Proposition verdict lines are scored **separately and openly** (`proposition-verdicts.json`). This hides the arm from the root-cause/severity scorer; it is not a fully double-blind design, since finding text can still reflect the prompt it came from. Evidence delivery per decisive line is classified evaluator-side (`evidence-delivery.json`) as `inline_pack`, `inline_diff`, `read_delivered`, `grep_result` or `unknown`: a missing Read record is `unknown`, never "not seen".

Derived per proposition (B/C) or per frozen target/control (A): `identified`, `evidence_reached` (tool log covers the decisive lines; N/A for C by construction), `verdict_correct`, `root_cause_correct`, `severity_correct`, `false_positive`, `technical_failure`, plus per-execution `novel_verified` / `false_positive` / `missed` for findings outside the frozen propositions. Root cause and severity are scored separately; path hits, self-reported completion, token counts and coverage credit never count as correctness. Partial valid findings survive an incomplete coverage report.

## 3. Hypotheses and how outcomes separate them

Let `hit(arm)` be the number of the 4 defect targets whose root cause is correctly stated (blind), `sev(arm)` how many of those also carry the frozen severity (±0 levels), `fp(arm)` the number of controls wrongly flagged (VIOLATED in B/C, P0–P2 finding on a control in A).

| Pattern (among the 4 defect workloads) | Reading (a candidate explanation, not a proof) | What it would support |
| --- | --- | --- |
| `hit(C) <= 1` | Even with the target named and the evidence in front of it the model does not reach the mechanism: reasoning, severity framing, or an evidence pack that was not good enough | no task or evidence mechanism will help this model/effort; inspect C records before concluding "reasoning" |
| `hit(C) >= 3` and `hit(B) <= 1` | Knowing the target is not enough; the evidence has to be put in front of the model | **evidence organization** (locating and assembling old/new/caller code) |
| `hit(B) >= hit(A) + 2` (and `hit(C)` not much above `hit(B)`) | The model can find and reason once it knows what to verify | **task identification** (which behaviors to verify) |
| `hit(A) >= hit(C) - 1` and `hit(C) >= 3` | The baseline already does it; this model is not the bottleneck on this sample | nothing to build here; revisit sample or model |
| `hit(A)`, `hit(B)`, `hit(C)` all within 1 | No clear signal | **No-Go / uncertain**: do not build anything on this evidence |
| Root cause correct in W4 but `sev` wrong in >= 2 cells | Severity judgment, not detection | a separate **adjudication/severity study**; not decomposition |
| `fp(B)` or `fp(C)` >= 2 of the 6 controls | Propositions or evidence push the model to over-report | any gain from B/C is offset; do not adopt a decomposition mechanism |

Between-arm differences of 1 target out of 4 are not a signal; with one execution per cell nothing here is a stable rate. Conditional results (e.g. P(correct | evidence reached)) are reported next to end-to-end ones and labelled as conditional.

Reading C versus B, B versus A, as asked in the task: if C succeeds where B fails, look first at evidence location/delivery in B's tool log; if B succeeds where A fails, at task identification/attention in A's log; if C still fails, separate (i) pack insufficient, (ii) reasoning error, (iii) wrong severity, (iv) output failure, in that order of inspection.

## 4. Counterexamples and what cannot be attributed

- **Attribution that must not be made:** a B>A difference could be extra prompt length, a different output contract, or run-to-run noise rather than "knowing the target"; C>B could be the longer prompt, or a pack that happens to contain the answer in plain code. A missing tool-log read does not prove the model did not see the code (it may have been in the inline diff).
- **Proposition leakage:** naming the function and branch localizes the review (that is the intervention) but must not state the mechanism; this is enforced by the frozen leak-term check, but wording that is still implicitly leading cannot be excluded. Controls exist to expose over-reporting driven by the proposition itself.
- **Evidence leakage:** pack text is real code from the pinned revisions; it contains the defective line by construction. That is the "sufficient evidence" intervention, not a leak, but it means a C success on a local error (W1) is weak evidence of reasoning ability.
- **Single run per cell, one model, one effort, historical cases:** no rate, variance, ranking or generalization claim. The DeepSeek loop's own final-turn stage (reduced effort) is part of the baseline and unchanged.
- **Not observable here:** hidden reasoning, whether a read line was actually attended to, and the cause of a malformed final JSON. Final-turn long tail and JSON reliability, Read de-duplication and concurrency are separate studies and are not mixed into any arm.

## 5. Scoring protocol

1. Frozen before any run: samples, propositions, evidence hashes, ground truth, rubric, order, limits (this document + frozen files).
2. After the run, `blind-results.json` (findings and coverage only; no arm, no prompt, no summary) is scored against `ground-truth.json` by an independent adjudicator that does not see `unblind-key.json`; findings outside the frozen propositions are verified statically from the pinned code before classification.
3. Unblind, aggregate per arm and per capability as in §1, apply §3. Keep the raw per-execution files and key together in a pinned archive commit retained by the research tag; only content that is reusable stays on `main` (AGENTS.md).

## 6. Historical budget and stop rules (no authorization to rerun)

- The live run **refuses to start** unless `DEEPSEEK_INPUT_PRICE_PER_MTOK`, `DEEPSEEK_OUTPUT_PRICE_PER_MTOK` and `DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK` are all set (the existing Actions variables). It **stops** after any execution whose cost is unknown, except a request rejected before any model work (`unavailable`/`config`).
- 15 executions maximum (5 x 3), each `deepseek-v4.1-flash` / `high` / 14 turns / 480 s / 0.50 USD nominal cap, **no fallback, no retry, no automatic enlargement**.
- Nominal ceiling 15 x 0.50 = 7.50 USD, which is an upper bound and **not** a billing cap (provider billing is opaque). Stop when cumulative known nominal cost reaches 3.00 USD or after 2 consecutive infrastructure failures (unavailable/timeout/execution/exception); a malformed result is a recorded delivery failure, not an infrastructure failure. Unknown cost is recorded as unknown and stops the run.
- Rough expectation from #143 (about 0.06 USD per execution, longer prompts in C): on the order of 1 USD nominal. This is an estimate, not a promise.
- The harness refuses live calls unless `BENCHMARK_LIVE=1` and `DIAGNOSIS_APPROVAL=RUN-CAPABILITY-DIAGNOSIS-15-EXECUTIONS`, runs the full offline preflight first, and stops on any preflight problem. Any change to the sample, propositions, evidence, order or limits requires a new freeze and a new approval.

## 7. Historical offline preflight (zero model calls)

In a separate checkout of the pinned archive, `node benchmark/capability-decomposition/diagnose.mjs preflight --transport <Transport-all checkout> --work <dir>` (pr-bot cases are read from that checkout) verified the real pinned inputs. The archive labels the saved preflight as a local rerun, not the discarded original Actions output:

- the complete expected set of 15 (workload, arm) cells, each once; fallback/retry disabled; ceiling arithmetic consistent;
- production `scripts/` and `.github/` identical to `main@6d05305`;
- `pr.diff` and changed-file hashes of all three cases equal the frozen hashes; every assigned file is an in-scope changed file; each workload is a single production batch whose diffs are all inline (no required Read, coverage source `inline_diff`);
- every evidence slice reproduces its frozen SHA-256; every target/control has frozen ground truth and its decisive text is present in the slices attached to it; packs stay under 20 KB;
- the old-side `base-target/` is built by production's own `materialize-safe-tree` (old-side mode at the merge-base) and the Gateway receives production's ignore array (`loadContext().ignore`), not the raw file text;
- no leak term in any proposition, no ground-truth id or later-fix reference in any evidence text;
- arm A equals the production prompt, B/C equal A plus exactly the proposition / proposition+evidence block (removing the block restores A byte for byte), A has no intervention, B has no evidence.

| Workload | assigned diff bytes | evidence pack bytes | prompt A | prompt B | prompt C |
| --- | --- | --- | --- | --- | --- |
| W1 | 55085 | 7030 | 73062 | 74453 | 82440 |
| W2 | 49466 | 6594 | 67447 | 68672 | 76059 |
| W3 | 61162 | 6020 | 79140 | 80467 | 87587 |
| W4 | 22720 | 3925 | 29884 | 31129 | 35670 |
| W5 | 18523 | 3110 | 26631 | 27801 | 31545 |

The archived `tests/review-capability-decomposition.test.mjs` covered the same properties with synthetic inputs and fake runners (execution order, no retry, stop rules, unknown cost, live refusal, blind export), and runs the real preflight when `CAPDECOMP_TRANSPORT` points at a Transport-all checkout. Not verified offline: that the live executor's tool-event capture works against the real DeepSeek endpoint (only its configuration path was exercised, which fails closed without a key), and that the evidence packs are readable to the model.

## 8. Follow-up candidates (pre-run list; superseded by §10)

Test-protection and cross-module lifecycle cases (`GT-07`, `GT-03`/`GT-04` with verified segment coverage); an independent severity-adjudication diagnostic; a second model/effort for the strongest pattern; automatic proposition derivation only if B beats A *and* the propositions turn out to be derivable without an oracle. No deterministic-analysis platform, call graph, multi-agent flow or scheduler is proposed.
