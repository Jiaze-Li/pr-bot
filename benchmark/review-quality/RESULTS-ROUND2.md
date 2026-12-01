# Round 2 results (diagnostic, 12 executions)

> **Archive note:** This is a frozen historical report. Its raw/derived evidence paths and historical replay instructions refer to the [complete experiment snapshot at `c641b69`](https://github.com/Jiaze-Li/pr-bot/tree/c641b69e08cc9256c00b605e9444d249dc639f00/benchmark/review-quality), not the lean checkout. See [CLOSURE.md](CLOSURE.md) for archive and replay instructions. No additional model calls are authorized.

> **Closure note:** the matrix, costs and raw records below are unchanged. Two analysis statements (GT-06 old-code visibility; "model-visible reads" for Sonnet High, which were recorded empty by a harness path bug) and the turn-budget comparison are corrected in [CLOSURE.md](CLOSURE.md); corrected derived reads are in `results-round2/derived/`.

One manual dispatch, run [46642267118](https://github.com/Jiaze-Li/pr-bot/actions/runs/46642267118), pr-bot `d77fffe` (current `main` incl. #139 plus this branch), pinned case and hashes unchanged. 4 workloads x 3 arms = 12 executions, production limits, no fallback, no retry, no stop rule triggered, no Claude tool-result anomaly (0 of 8). Raw outputs, prompts, tool-call logs and Claude transcripts are in `results-round2/`; adjudication in `results-round2/adjudication.json`. Targeted probes, one pass per cell: not a rate, not a repository-wide recall.

## Per-target matrix (8 targets: 6 P0-P2 workload defects incl. GT-01, GT-06, GT-08, GT-03, GT-04, GT-07, plus P3 GT-09, GT-10)

| Target | Sev | E DeepSeek high | F Sonnet medium | G Sonnet high |
| --- | --- | --- | --- | --- |
| GT-01 plotting loop variable | P1 | credited, missed (never opened the decisive lines) | credited, missed (1 Grep) | credited, missed (23 calls, theme.py not read in the model-visible reads) |
| GT-06 safe-off list | P2 | credited, missed (read old code 8 times) | credited, missed (no tool calls) | credited, missed (5 old-code reads) |
| GT-07 loosened assertion | P2 | credited, missed | credited, missed | credited, missed |
| GT-08 layout patch on wrong module | P2 | not covered (reported file unreviewed, facade unverifiable) | credited, missed | **detected** |
| GT-09 count loosened | P3 | credited, missed ("cosmetic") | credited, missed | credited, missed |
| GT-10 hasattr guard | P3 | credited, missed ("cosmetic") | credited, missed | credited, missed |
| GT-03 readback dict | P2 | credited, missed | not covered (no tool calls, said unreviewed) | reviewed per its report but strict credit 0 (see note), missed |
| GT-04 controls stay disabled | P2 | credited, missed | not covered | same as GT-03 |

Recall on the 8 targets: **E 0/8, F 0/8, G 1/8** (P0-P2: G 1/6, P3: 0/2 for all). One novel verified finding: E on W4, motor Read angle / Interface info buttons removed from the panel (old `app.py:5573-5578`, no caller of the read/info action in HEAD; impact not fully traced). No false positive was adjudicated in any arm. Note on W4: F and G reported the 756-line segment as partly reviewed (`complete=false`) because the segment header tells the model it is part of a larger file, so strict production credit is 0 for both; this is a harness artefact of the segment label, reported rather than corrected after the fact.

## Cost, time, effort (nominal, not bills)

| Arm | Nominal cost | Wall time | Turns | Tool calls | Notes |
| --- | --- | --- | --- | --- | --- |
| E DeepSeek high | $0.23 | 838 s | 13-14 per run (cap binds) | 84 | read base-version in 3 of 4 workloads |
| F Sonnet medium | $0.53 | 39 s | 2-4 | 3 | 0 tool calls in 2 of 4 runs, never opened base-version |
| G Sonnet high | $1.29 | 210 s | 15-26 | 68 | read base-version in 3 of 4 workloads |
| Total | $2.05 | | | | inside the 1.5-3 USD estimate |

## What this answers

1. **Does Sonnet high find more than Sonnet medium?** Yes, on this sample: 1 of 8 versus 0 of 8, with 23x the tool calls and 2.4x the cost. The one hit (GT-08) is exactly the cross-file import trace that medium never attempted. One detection is not a rate.
2. **Is effort the main lever?** Partly. Medium effort stopped after 2-4 turns and often made no tool call; high effort investigated, used the pre-change files and found one defect. It still missed GT-01, GT-06 and the three test-integrity defects even when the evidence was inline or opened.
3. **DeepSeek high versus Sonnet?** Not separable here (different tool loops, cost caps, turn behavior; DeepSeek hit the 14-turn cap every time). DeepSeek was cheapest (0.23 USD) and slowest (14 min) and, like Sonnet medium, found none of the targets. On W3 it explicitly weighed the loosened assertions and called them cosmetic, the same judgment error as round 1.
4. **Did the measurement fix work?** Yes: inline delivery removed the offload failure (no anomaly in 8 Claude runs, every file credited except W4 as noted), effort is recorded, and base-version reads are visible. The base-version files were used (E and G opened old code in 6 of 8 relevant runs) yet GT-06, whose old `CURR 0` line is there, was still not noticed: access to old code is necessary but not sufficient.
5. **What to change first?** Evidence points at review depth and judgment, not at context supply alone: the cheapest signal is that raising Sonnet's effort produced the only new detection. A production decision still needs a larger and wider sample; this PR does not recommend a production change. Candidates in order of evidence: reviewer effort or an explicit investigate-before-concluding requirement for refactors, bounded inline segments for oversized diffs (round 1), and then offering pre-change files.

## Limits

- 12 executions, 8 targets, one repository and one case: probes, not statistics. One detection (G) and one novel finding (E) are anecdotes, not rankings.
- E versus F/G confounds model with provider mechanics and effort scales; only F versus G isolates effort.
- Adjudication was light, static and not blind.
- The W4 segment label caused strict coverage credit to be 0 for F and G even though G reviewed it with tools; W4 conclusions rest on the models' own reports.
- Round-2 prompt is the revised prompt plus one base-version sentence, not the production prompt; it measures what depth can find, not what production finds today.
- Claude Grep results are not in the transcript-derived read evidence (only Read results are parsed); old-code access for Claude is counted from tool-call inputs.
