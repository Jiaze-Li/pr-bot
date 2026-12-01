# Follow-up investigation of round 1 (no new model calls)

> **Archive note:** This is a frozen historical report. Its raw/derived evidence paths and historical replay instructions refer to the [complete experiment snapshot at `c641b69`](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality), not the lean checkout. See [CLOSURE.md](CLOSURE.md) for archive and replay instructions. No additional model calls are authorized.

Scope: #140 owns measurement, evidence and diagnosis. Round 1 (24 executions, run `46586354778`, harness `ca182d0` over pr-bot baseline `112dc59`) is preserved byte for byte and is not reinterpreted with newer code. Everything below was derived offline from its raw records, the frozen `pr.diff` and the code now on `main` (`ea19fba`, which contains #139). **No paid call was made for this follow-up.** `main` was merged into this branch only so that round 2, if approved, runs on current `main`.

Reproduce: `node benchmark/review-quality/audit.mjs --work <prepared work dir>` (regenerates `results/audit.json`), `node --test tests/review-benchmark-followup.test.mjs`.

## A. Does #139 fix the panel workload? No.

At `main` the across-attempt segmentation (`scripts/review.mjs`) applies only when `readCallsFor(bytes) > turnReads`, with `turnReads = maxTurns - 4 = 10` and one read counted per 200,000 bytes. So a single file's diff is segmented only above **2,000,000 bytes**, and when it is, a segment is up to `(turnReads - 1) * 200,000 = 1,800,000` bytes. The frozen panel diff is **212,958 bytes** (2 reads): it is not segmented, and even if it were, one segment would hold the whole file. Verified on the pinned case and by deterministic tests (`tests/review-benchmark-followup.test.mjs`):

- `planBatches` returns the same single solo bin for shrink 0 to 4: shrinking changes how *other* files are packed, never a solo file.
- Three accepted results with no new credit raise the file's `unit_failures` to `UNIT_LIMIT`; the file is then **parked**, not split, and a parked file is never credited, so that head cannot become READY.

The two constants are asserted against the production source text, so the analysis fails loudly if they change.

## B. Gateway-delivered bytes versus model-visible evidence

The Sonnet B2 records (arms B and D) say the SDK saved oversized tool results to files the model could not open (it only has the gateway tools). The facts:

| Execution | Largest single diff Read (text bytes, before the `N: ` prefixes) | Gateway log says the whole 5,000-line block was delivered | Model's own report |
| --- | --- | --- | --- |
| B / B2 | 56,408 (2 reads) | no (2 of ~4 chunks) | unreviewed, 0 credited |
| D / B2 | 74,207 (3 reads) | **yes, 100%** | unreviewed, 0 credited |
| B / B4, D / B4 | 37,575 / 37,597 (3 reads) | yes | reviewed, 1/1 credited |
| A / B2 (DeepSeek) | 38,439 (6 reads) | yes | reviewed (its tool loop inlines every result) |

- D / B2 is the exact false-credit hazard: the gateway log was complete while the model saw nothing. Credit followed the model's honest report, not the log. A model that had claimed the file would have been credited for material it never saw.
- Both Sonnet arms attributed the failure to "cost budget ran out". That is wrong: nominal cost was **10.2% and 10.4% of the 0.50 USD cap** and 4 and 5 of 14 turns were used. The binding constraint was that offloaded output could not be re-read.
- The usable chunk size is therefore provider and SDK dependent: Reads of about 30 to 38 KB were credited, reads of 56 to 74 KB were not. The production planner assumes 200,000 bytes per Read for every provider.
- **Not verified:** the exact SDK threshold and mechanism. The bundled CLI (2.1.332) reads `MAX_MCP_OUTPUT_TOKENS` and otherwise a built-in default, and the review provider does not set it, but whether that setting is what triggered the offload was not observed live. The new tests pin only our own arithmetic (visible lines = numbered lines literally present in the tool result), not SDK behaviour; a mock does not reverify the live SDK.

Measurement consequence for round 2: read evidence for Claude is derived from a transcript tee of what actually reached the model, not from the gateway log, and every round-2 workload is delivered inline so no result depends on an oversized Read.

## C. Coverage versus depth versus judgment

Classification per (arm, defect), from `results/audit.json`:

| Arm | Detected | Credited but missed | Not covered (no model-visible evidence) | Technical failure |
| --- | --- | --- | --- | --- |
| A DeepSeek / production | 0 | 6 | 0 | 4 |
| B Sonnet / production | 0 | 6 | 4 | 0 |
| C DeepSeek / revised | 0 | 10 | 0 | 0 |
| D Sonnet / revised | 0 | 6 | 4 | 0 |

Recall is 0 for all arms under every cut: all ten (0/10), P0 to P2 only (0/8), and P3 only (0/2; GT-09 and GT-10). Recall on credited, inspectable opportunities is also 0 (0/6, 0/6, 0/10, 0/6). The two P3 defects do not change any conclusion.

What the records show about each miss (reads are from the gateway's Read log; Grep inputs were not retained in round 1, so a Grep of the old code cannot be ruled out):

- **Technical failures only:** A / B5 (HTTP 503) removed four opportunities (GT-07 to GT-10); C / B4 (schema-invalid JSON) and C / B6 (503) held no frozen defect.
- **No model-visible coverage:** B and D on B2 (GT-02, GT-03, GT-05, and the panel half of GT-04).
- **Evidence never opened:** in B1 (GT-01), arms A, B and D never read `theme.py`; only the inline diff was seen. In B3 (GT-06) no arm read any `pr.diff` range, where the old safe-off list lives. Sonnet said so itself: B "callers and callees were not read", D "did not trace callers or compare against the old code ... the budget was minimal" at 27% of the cap and 2 turns.
- **Read and judged wrong:** C / B1 read `theme.py` lines 560 to 1073, covering **both** GT-01 sites (799 and 887), and still reported nothing. C / B5 explicitly named the loosened assertions (`later count >= 1`, `SR830_DISPLAY_XY_COMMANDS count >= 3`) and judged them legitimate API changes. A / B2 read the entire panel diff in six reads, reported one false P1 and none of the four real defects.
- **Visible by construction:** for GT-07, GT-09 and GT-10 the old and new assertion are adjacent `-`/`+` lines inside the assigned inline diff, and the three credited arms still missed all of them (9 credited misses). These are judgment misses, not evidence problems.

Was the old/new evidence available? Only partly. For GT-01 to GT-06 the old code exists **only** in the deletion block of the old monolith (`app.py`, `pr.diff` lines 15,958 to 30,194, about 588 KB), which is not part of any assigned batch and sits 12,000 to 17,000 diff lines away from the new site. The HEAD snapshot contains only the new 30-line facade. A reviewer therefore cannot see "what the code used to do" unless it deliberately reads that other block. This matches the observed behaviour (models inspected new files and callers, almost never the old text).

Replay versus new experiment: the production prompt text for all six batches is identical (after normalising the random per-run markers) on current `main` and in round 1, and prompts are identical across the providers. Round 1 was run on `112dc59`; planner, segmentation and credit rules changed in #139, so a round on `main` is a new experiment and is labelled as such. Claude's effective effort was not recorded in round 1 (the provider defaults to `medium` without echoing it); the table value comes from the provider source.

Audit result for the benchmark itself: hashes, resolved model ids (`deepseek-v4.1-flash`, `claude-sonnet-5-5`) and per-batch prompts are consistent; scoring is by root cause against the frozen key; only B2 had a measurement defect (credit available to the log, not to the model). Verdict: **round 1 does not show that either model is incapable; it shows that the method as built produced no evidence on 4 of 10 defects for Sonnet, 4 of 10 for the failed DeepSeek execution, and that models given inspectable evidence did not use it**.

## D. Round 2: one bounded diagnostic (prepared, not authorized)

Files: `manifest-round2.json` (frozen), `round2.mjs`, workflow job `round2`. Verified offline with injected fake runners (12 calls, ceiling respected, prompts carry no answer-key text, approval gate refuses without the phrase).

Workloads (same historical case, selected before any run, delivered inline): W1 plotting module (55 KB, 4 files, 3 clean tests); W2 state/macro/controllers behavior preservation (49 KB, 8 files, small clean modules); W3 changed tests and CI check (61 KB, 5 files, one clean test); W4 a 33 KB inline segment of the panel diff (control enabling, macro busy/finished, environment readback) for the cross-module case. Frozen segment hash is in the manifest. Targets: GT-01, GT-06, GT-07 to GT-10, GT-03, GT-04. Probes, not a recall estimate.

Arms (same revised prompt plus one generic sentence that pre-change files are readable under `base-version/`, same tools): E DeepSeek high, F Sonnet medium, G Sonnet high. 3 x 4 = **12 executions**, production limits (14 turns, 0.50 USD each), no fallback, no retry.

Measurement fixes made before any spend: pre-change files mounted read-only (61 files, 1.5 MB, answer-free); inline delivery; Claude read evidence from the transcript tee; effort set and recorded per arm; full Read/Grep/Glob call log kept; effort and approval gates in the harness.

Stop conditions: an arm stops after 2 consecutive infrastructure failures; an arm stops starting workloads at 1.50 USD cumulative nominal cost (a start threshold: worst case 2.00 USD per arm with one in-flight execution); if a Claude Read result reaches the model without the gateway footer (offloaded or truncated), that arm starts no further workload. The Claude arms F and G are separate jobs, so each is stopped only by its own transcript. A false anomaly would stop an arm early, which fails safe but would be reported. Visible lines are counted as contiguous runs of numbered lines actually present, never as first-to-last. Expected nominal cost about 1.5 to 3 USD in total (round 1 was 0.33 to 0.90 per 6 executions).

What it isolates: F versus G is the effect of Claude effort on identical input. E versus F/G mixes model with provider mechanics (different tool loops, cost caps, effort scales) and is **not** a pure model comparison. DeepSeek used the full turn budget in every round-1 execution and Sonnet used 2 to 7, so the turn cap may bind one arm only; the report must state that. One pass per cell: no rates.

## E. Production follow-ups the evidence supports (not done here)

1. Size read chunks and segments by what the provider can actually deliver to the model, not 200,000 bytes; alternatively deliver oversized diffs inline in bounded segments (adaptive chunking). Evidence: A and B above.
2. Credit read evidence from model-visible content, or at least treat a model's "could not examine" as authoritative as it already is. Evidence: D / B2.
3. Record Claude's effective effort. Evidence: round-1 meta.
4. Whether to offer the pre-change file versions to the production reviewer depends on round 2; no recommendation yet.

Out of scope here: #141 (bounded parallelism) and any production scheduler, provider, prompt or contract change.
