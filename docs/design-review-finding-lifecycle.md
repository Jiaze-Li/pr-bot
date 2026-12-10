# Review finding lifecycle and recoverable capacity

Status: implemented. The behaviour is specified in [`review-contract.md`](review-contract.md) (Findings capacity, Reopening); this file records why.

## Incident

[SpinLab #390](https://github.com/Jiaze-Li/SpinLab/pull/390), [review state](https://github.com/Jiaze-Li/SpinLab/pull/390#issuecomment-7557469834): 40 retained P0-P2 entries (7 FIXED, 19 REFUTED, 9 STILL_OPEN, 5 OPEN), 2 omitted, `STOPPED` / `findings_overflow` on every later run.

Causes: closed entries counted against the 40 cap; overflow aborted the run and latched forever; the reviewer never saw closed findings, so it reported them again in new words, and an identical re-report silently reopened a refuted one.

## Decisions (2026-12-10)

- Cap unresolved findings only. More than 40 open findings need not all be listed: fix the listed ones and review again.
- Stay on schema 3 with one comment. Rejected for now as cost without a present need: continuation comments, a v4 schema and migration, alias records.
- No automatic semantic deduplication: merging two different defects loses a real bug, which costs more than a repeated report. Showing tracked findings to every batch is the remedy.
- Unlisted blockers are a debt only a full-coverage review can clear, so recovery never trades a deadlock for a false READY.

## Rollout

The consumer must accept more than 40 entries first: merge and install [agent-delivery #55](https://github.com/Jiaze-Li/agent-delivery/pull/55) before merging this change.
