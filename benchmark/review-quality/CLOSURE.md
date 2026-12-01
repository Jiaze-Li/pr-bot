# #140 closure: corrections and conclusions

Scope: final bounded cleanup after the two-round investigation. **No model call was made; no production scheduler, provider, prompt or contract code changed.** The 36 historical executions (24 in round 1, 12 in round 2), the raw records, the adjudication, the validated detection matrix and the nominal costs are unchanged. The only code touched is the benchmark harness (`round2.mjs`), one new offline script and tests.

Reproduce: `node benchmark/review-quality/reconstruct-round2.mjs` (regenerates `results-round2/derived/model-visible-reads.json`), `node --test tests/review-benchmark-closure.test.mjs`.

## Archive and lean checkout

The complete two-round experiment (all 36 execution records, per-arm summaries, adjudications, audit, corrected derived reads, original workflow, harness and historical tests) is preserved without alteration at [`c641b69e08cc9256c00b605e9444d249dc639f00`](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality), retained by the [`archive/review-quality-2026-12-01` branch](https://github.com/Jiaze-Li/pr-bot/tree/archive/review-quality-2026-12-01). [Round 1 evidence](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality/results) · [Round 2 evidence](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality/results-round2). These are Git refs, not expiring Actions artifacts.

The lean checkout keeps the reports, frozen manifests/ground truth, experiment scripts, and reusable offline unit tests. The historical raw/derived JSON and six tests tied to the frozen scheduler behavior or archived records live in the pinned archive instead; the general production regression suite is unchanged. The completed paid benchmark workflow is retired on the lean branch; the original manual provider-verification workflow is restored.

For exact historical offline verification, fetch the archive branch and use a separate detached worktree at the pinned commit:

```sh
git fetch origin archive/review-quality-2026-12-01
git worktree add --detach ../pr-bot-review-quality-archive c641b69e08cc9256c00b605e9444d249dc639f00
cd ../pr-bot-review-quality-archive
npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund
npm test
npm run test:compat
node benchmark/review-quality/reconstruct-round2.mjs
```

These are offline evidence/test operations, not authorization to run a paid benchmark. Historical reproduction references below assume that archived checkout. New experiments require a fresh approved scope and explicit live-call authorization.

## 1. Measurement attribution repaired

**Defect.** At `9dac20e`, `visibleReadsFromTranscript` resolved a transcript Read input with a bare `path.resolve(file_path)`, i.e. against the *process* cwd. The Gateway resolves a relative path against its own cwd (the work dir) and, if that is outside the read roots, against `safe-target` (Glob/Grep output form); every Sonnet Read in round 2 used such relative inputs (`transport/ppms/ui/panel.py`, `base-version/...`), so none matched a root and the `model_visible_reads` field of all four Sonnet High records was empty although 29 Read results reached the model.

**Fix (harness only).** `readKeyFor` in `round2.mjs` mirrors the Gateway's Read semantics (absolute -> normalised; relative -> gateway cwd first, then `safe-target`; containment per root; realpath when the file exists, lexical otherwise), and `runRound2Arm` now passes the real work dir. Deterministic tests cover absolute, workdir-relative and safe-root-relative inputs, the base-version mount, the context root, escapes and prefix look-alikes, and check key agreement with a real `ReadOnlyToolGateway` on a real directory tree.

**Reconstruction (no inference).** `results-round2/derived/model-visible-reads.json` is derived from the unmodified raw records: each Read's input path plus the `visible_runs` recorded at run time (contiguous numbered lines literally present in the tool result). Error results, results without the Gateway footer, and records with no `visible_runs` are listed as unknown, paths matching no root as unattributed, never as seen. All 8 Claude records reconstruct with zero unknown and zero unattributed reads, and the reconstructed file set equals the Gateway's read log for every record (nothing the Gateway delivered was missing from the model, nothing extra was visible), which is an independent cross-check. Sonnet medium (F) read no file. Arm E (DeepSeek) is not reconstructed: its loop inlines every result, as recorded. The raw `model_visible_reads` fields stay empty on purpose.

**Effect on the round-2 report.** No detection, label, cost or credit changes (all workloads were inline, so credit never depended on Reads). Two analysis statements are corrected:

- "GT-06, whose old `CURR 0` line is there, was still not noticed" overstated what the model saw. The answer key cites the old lines at `app.py:4930` and `:5271`; none lies inside any Read span that Sonnet High had in W2 (its base-version spans were 6738-6832 and 9495-9569), and its searches there did not target those strings. For GT-06 the evidence was available to open but **not shown to the model**. By contrast the old lines for GT-01 (`app.py:6308`, `6320`, inside 6263-6472) and GT-03 (`6520-6525`, inside 6520-6789) were inside Sonnet High's Read spans and were still not acted on. Caveat: this assumes `base-version/.../app.py` is numbered as the key cites it; the mounted work dir was not kept, so it is not re-verified against file bytes. Grep hits are not parsed, so a line shown only by a Grep is not counted.
- "theme.py not read in the model-visible reads" for GT-01 was vacuously true before; it is now supported (Sonnet High W1 read panel.py, base-version app.py and four tests, not theme.py; the new site was in the inline diff).

## 2. Turn accounting: what is and is not established

- Supplied: `REVIEW_MAX_TURNS=14` -> `limits.maxTurns=14` -> `query({ options: { maxTurns } })` in `claude-provider.mjs`; records show `meta.max_turns = 14` for every execution. That is the value *we passed*; the SDK forwards it to its bundled CLI, whose enforcement is not inspectable offline.
- Observed: Sonnet High reported `num_turns` 26 / 15 / 21 / 15 with `ok = true` (no `error_max_turns`). Sonnet medium reported 3 / 2 / 4 / 2. In all 8 Claude records `num_turns` equals the number of `tool_use` blocks in the transcript plus one. In W1 two of those blocks were `StructuredOutput` (the first was rejected as an error and retried), W2-W4 one each.
- Therefore: a hard cap of 14 was **not** demonstrated for the Claude arms; either the SDK counts or enforces `maxTurns` differently from "number of API round-trips", or it does not stop at the cap in this configuration (structured-output turns and the final turn are plausible exceptions but unverified). Which one cannot be resolved without a live call, and none was made.
- DeepSeek (E) is capped by our own loop (`explorationTurnLimit`, 13-14 turns observed, cap binding every time). So **the arms did not have a demonstrably equal effective turn budget**: E was held to 14 and bound by it; G ran past 14 reported turns. Gateway call quotas (`maxTurns * 4 = 56`) were not reached by any arm (max 23). The prompt's "14-turn budget" sentence was therefore a statement to the model, not an enforced limit, for Claude. Conclusions that compare E with F/G, or G's extra investigation with a "same budget", are weaker than the round-2 text implied. F versus G still differ in effort and in how many turns the model chose to use; that G exceeded the nominal budget is part of what F-versus-G measured, not a controlled variable.

## 3. Findings, by evidence level

### Confirmed engineering defects (shown by code and raw records)

1. **Oversized solo work does not shrink.** A single file's diff is segmented only above 2,000,000 bytes at `main`; the 212,958-byte panel diff stays one solo unit, shrinking never splits it, and three no-credit results park the file so the head cannot become READY (deterministic tests in `review-benchmark-followup.test.mjs`).
2. **Gateway delivery is not model visibility.** Round 1 D/B2: the Gateway log said a 5,000-line block was fully delivered while the model saw nothing (SDK offload to a file it could not open); credit followed the model's honest report, not the log. The 200,000-byte-per-Read planner assumption is not true for the Claude path (about 30-38 KB credited, 56-74 KB not).
3. **Measurement of the benchmark itself** had the path-attribution defect fixed above (harness, not production).

### Experimental observations (probes; one pass per cell; not rates)

- Recall on the frozen targets was 0 for every arm in round 1 and E 0/8, F 0/8, G 1/8 in round 2 (GT-08, the cross-file import trace). Some defects were missed by every arm even when the old and new code were adjacent in the inline diff (GT-07, GT-09, GT-10) or inside a Read (GT-01, GT-03).
- Sonnet High investigated far more than Sonnet medium (68 versus 3 tool calls) and found the only new target; DeepSeek found none of the 8 and one verified novel issue.
- Arms differ in tool loop, effort scale, cost cap and, per section 2, effective turn budget: E versus F/G is not a model comparison.

### Hypotheses (not supported strongly enough to act on)

- Splitting a refactor review into behavior-oriented units (one behavior, its old and new sites and callers) would raise recall more than more effort or more context. Untested.
- Verification phrased as "what behavior did this change preserve or lose" would help the loosened-assertion class. Untested.

## 4. What this does not conclude

- It does not conclude that model intelligence is irrelevant, or that old-code access, higher effort, or the revised prompt independently solves recall: each was varied only in part, never alone on a large sample, and the one detection came with all three present.
- W4's strict-credit 0 for F and G is a harness artefact of the segment label (partial-credit artefact) and stays as reported.
- One repository, one case, 8 targets, 12 round-2 executions: limits on every statement above.

## 5. Follow-up tasks (not done in this PR)

(A) Review Evidence & Context Integrity: bounded delivery and adaptive segmentation, truthful (model-visible) evidence, controlled old-version access, execution diagnostics including real turn accounting. (B) Review Methodology & Task Decomposition: research and validation of behavior-oriented review units. #141 keeps bounded parallelism and performance.
