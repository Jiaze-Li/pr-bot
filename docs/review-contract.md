# Review result contract (schema_version 3)

Owner: pr-bot. Consumers (`agent-delivery`) pin this file and `tests/fixtures/review-contract.json` by commit SHA. Code: `scripts/review-lite-contract.mjs` (parse, validate, render, consumer decision). Regenerate fixtures with `npm run review:fixtures`; check any fixtures file with `npm run test:compat -- --in <file>`.

## The one record

One conversation comment per PR, authored by the review App (`jiaze-claude-review-bot[bot]`, type `Bot`). It starts with the locator `<!-- agent-delivery:v1 -->` (a locator only, not a version), then a ```json block, then text generated from the JSON. Only the JSON is authoritative. The commit status `claude-review-bot/review` is its projection.

```jsonc
{
  "schema_version": 3,
  "repo": "owner/repo",
  "pr_number": 123,
  "head_sha": "<40 hex>",            // the HEAD this state describes
  "status": "IN_PROGRESS | CHANGES_REQUESTED | READY | STOPPED",
  "reason": "human readable",
  "scope": {
    "merge_base_sha": "<40 hex>",
    "requirements_sha256": "<64 hex>",
    "requirements_truncated": false,
    "files_sha256": "<64 hex>",
    "total_files": 12,
    "skipped_files": 0
  },
  "review": { "kind": "full | incremental", "from_sha": "<40 hex, incremental only>" },
  "batches": { "total": 1, "usable": 1, "partial": 0, "failed": 0 },
  "coverage": {                      // optional while IN_PROGRESS
    "kind": "full | partial",
    "files_total": 12,
    "files_assigned": 12,
    "files_unassigned": 0,
    "files_failed": 0,
    "bytes_total": 12000,
    "bytes_unassigned": 0,
    "unassigned_paths": [],
    "failed_paths": [],
    "not_examined_paths": []
  },
  "execution": {
    "elapsed_seconds": 42,
    "warnings": [ { "code": "malformed_output | output_normalized | format_repair | partial_declared | batch_failed | fallback_used | provider_unavailable | provider_error | timeout | slow_run", "count": 1, "detail": "..." } ]
  },
  "evidence": { "status": "used | absent | stale | oversized | invalid", "sha256": "<64 hex, used only>" },
  "findings": [
    { "id": "F001", "severity": "P0|P1|P2|P3", "title": "", "path": "", "failure_path": "", "verification": "OPEN|FIXED|STILL_OPEN|REFUTED|UNVERIFIED", "checked_head_sha": "<40 hex>", "note": "..." }
  ],
  "stop_code": "execution_failed | time_limit | findings_overflow | scope_changed | pr_inactive", // STOPPED only
  "omitted_blockers": 1,             // findings_overflow only, >= 1
  "pending_omitted": 1,              // optional, >= 1, never on READY; see Findings capacity
  "run_id": "1001",
  "updated_at": "ISO"
}
```

A blocking finding is `severity in P0..P2` and `verification` not in `['FIXED', 'REFUTED']`. P3 never blocks and is not a historical verification assignment.

## Findings capacity

- At most 40 **unresolved** P0-P2 findings are listed. FIXED and REFUTED history does not count.
- Closed history is bounded only by the comment size. When a record does not fit, closed entries are shortened (`failure_path` emptied, `title` and `note` cut to 80 characters) and then evicted oldest first. Unresolved findings and findings closed on the record's HEAD are never evicted. A consumer whose saved observation predates an evicted finding's closure reports it as vanished and needs a human reset.
- The count is taken after a run's verdicts are applied; a run is never aborted for it. Above 40, earlier open findings keep their place, then ids already published during the run, then new ones by severity. The run ends `STOPPED` / `findings_overflow` with `omitted_blockers`. This is not permanent: the next push or authorized trigger reviews in full.
- `pending_omitted` records blockers that were not listed. Every later record carries it until a full review with full coverage concludes without overflowing. Until then there is no incremental review and no `READY`: a partial run with no open blocker ends `STOPPED` / `findings_overflow`. A legacy overflow record (`omitted_blockers` without `pending_omitted`) is treated the same way. A `CHANGES_REQUESTED` record carrying it is reused on the same HEAD like any other conclusion; the push that fixes the listed blockers starts the full review. A PR too large to ever reach full coverage cannot clear it and has to be split or have the bot comment reset by a human.

## Reopening

Every batch is shown the findings already tracked, with the reason each closed one was closed. An identical re-report of a REFUTED finding is ignored unless it carries `new_evidence`; an identical re-report of a FIXED finding reopens it as a regression. A reworded challenge reopens an id only with `reopens`, `new_evidence` and the same path. There is no semantic matching: other rewordings are new findings.

## Consumer rules (`evaluateV3Comment`)

Decision is one of `READY | CHANGES_REQUESTED | STOPPED | WAIT`. `WAIT` is a display result ("no usable final state yet"), never a remote status.

1. The comment must be authored by the trusted bot identity with type `Bot`, carry the marker, and parse as a `schema_version: 3` state for this repo and PR (otherwise `WAIT`, `fatal: false`); if a `schema_version: 3` state for this PR fails `validateV3State` or drops previously seen blocker IDs, return `WAIT` (`fatal: true`).
2. `head_sha` must equal both the consumer's local HEAD and the remote's current HEAD; otherwise `WAIT`. For `READY` and `CHANGES_REQUESTED`, `scope.merge_base_sha` and `scope.requirements_sha256` must match the current PR scope; otherwise `WAIT`. A trusted `STOPPED` for the current HEAD is reported as `STOPPED`.
3. `IN_PROGRESS` is `WAIT`. Otherwise the decision is the status.
4. Contradictory states (e.g., `READY` with an open blocker, `coverage.kind === 'full'` with failed/unassigned/not_examined files or failed batches, or `STOPPED` without a valid `stop_code`) are rejected (`fatal: true`, `WAIT`).
5. For a current concluded (`READY`/`CHANGES_REQUESTED`) state with `review.kind === 'full'`, `coverage.files_total` must equal `scope.total_files - scope.skipped_files`, whether `coverage.kind` is `full` or `partial`; otherwise `WAIT` (`fatal: true`) and the producer neither publishes nor reuses it. This is checked after the stale-scope rules, so stale states stay non-fatal `WAIT`. Incremental reviews report delta coverage and are exempt.

## Execution rules

- Non-draft PRs only. One workflow run executes up to 8 risk-ordered batches (`MAX_EXECUTIONS = 16` including fallback) within a 30-minute wall-clock cap; there is no cross-workflow continuation.
- Reviewer prompt policy: re-review verifies assigned blockers first; a new blocker needs a concrete failure mechanism, material consequence and attribution to the PR or its revision; explicit accepted tradeoffs and bounded partial READY are domain evidence, never an automatic waiver (prose cannot waive a blocker; REFUTED needs current-code evidence). Prompt wording does not change schema, scope or budgets.
- Incremental review applies only when exact ancestry, merge base, requirements digest, a concluded full-coverage baseline with consistent file counts, a delta of only modified, added or deleted files that are all in the PR's own diff (no renames) and a single batch all hold. Open blockers whose paths are outside the delta are added to that one batch; if delta plus blocker files exceed it, the run falls back to a full review. Every selection logs `lite_scope {kind, reason}`.
- Earlier open blockers are re-verified on the new HEAD (`FIXED`, `STILL_OPEN`, `REFUTED`, or `UNVERIFIED` on omitted/failed paths).
- Requirement digest hashes the untruncated PR title and body with only `<!-- pr-bot:report:begin -->...<!-- pr-bot:report:end -->` stripped (the model prompt text is bounded to 8,000 chars). Optional verification evidence inside `<!-- pr-bot:verification:begin head=<sha> -->...<!-- pr-bot:verification:end -->` is passed as an untrusted lead when `head` matches the current HEAD and size <= 4,000 chars.
- Any legacy v2 record is rejected rather than silently discarded and requires manual cleanup.
