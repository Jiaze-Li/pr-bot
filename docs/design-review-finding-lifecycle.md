# Review finding lifecycle and recoverable capacity (design proposal)

Status: proposed; implementation and validation pending.
Decision authority: Jack approved opening a draft PR for this design on 2026-12-10. Technical details below are proposed implementation choices, not a waiver of any existing review requirement.

## Motivation

Incident: [SpinLab #390](https://github.com/Jiaze-Li/SpinLab/pull/390), [review state](https://github.com/Jiaze-Li/SpinLab/pull/390#issuecomment-7557469834), HEAD `e8d35107403ff395950278d784ccaec5d02d51f0`. The v3 record retained 40 P0-P2 entries: 7 FIXED, 19 REFUTED, 9 STILL_OPEN and 5 OPEN; 2 additional blocker entries were omitted. These are entry counts, not independently confirmed unique defects. The run reported `findings_overflow` and a STOPPED status. Several live and historical entries describe the same failure mechanism (harmonic selection, RT channel selection, Plot reopen/replace). The omitted findings are not recoverable from this comment alone.

The problem is deterministic, not primarily a choice of reviewer model:

- `review-lite-output.mjs` derives identity from path + title + failure_path, so ordinary paraphrasing creates new IDs. It also counts all retained core entries against MAX_FINDINGS, even if they are no longer blocking.
- `review-lite.mjs` checks capacity during batch progress with applyResolutions=false, aborting before accepted current-round resolutions can be applied. Both plan and run latch STOPPED/findings_overflow, including on later triggers.
- `review-lite-contract.mjs` limits all core entries and requires previously seen blocker IDs to remain visible. Simply deleting closed entries would violate the consumer contract. The 60,000-character comment cap is real, but it is a representation limit, not a reason to stop reviewing a PR forever.

## Principles and scope

The purpose of review is to identify and resolve material defects, not to maximize findings. Correct fixes and concrete counter-evidence should allow a review to converge. No resource limit may create a permanently unrecoverable PR. A failure to complete review is not a PASS. Preserve independent reviewer judgment and evidence; a worker's rebuttal alone cannot close a finding.

Keep the existing trigger, exact-HEAD/scope checks, risk-ordered batching, bounded executions and wall time, provider selection/fallback, incremental review, severity meanings and commit status context. Do not introduce an additional reviewer agent, embedding service, database, automatic merge, or a larger permanent findings cap as the primary solution. Do not change SpinLab as part of this PR. Do not use overflow recovery to waive real blockers.

## 1. Canonical finding lifecycle

Maintain one canonical record per concrete defect, with a stable ID allocated once. Store current severity, location, concrete failure mechanism/consequence, verification, checked HEAD, and resolution evidence. Keep OPEN, STILL_OPEN and UNVERIFIED active; FIXED and REFUTED closed. P3 remains non-blocking and run-local as before.

When a duplicate is identified, preserve the duplicate ID as an alias (DUPLICATE or equivalent explicit non-blocking record) pointing to the canonical ID. Alias chains must resolve to one extant canonical record and cannot cycle. Existing IDs remain addressable even when their full descriptions are compacted. A canonical finding remains blocking until an admissible verification resolves it; marking a duplicate does not resolve the underlying defect.

Separate active findings and closed history in the representation or equivalent logical views. Closed history can be compacted to ID, disposition, canonical reference (if applicable), checked HEAD, concise resolution evidence and enough identity context for later matching. No silent deletion of an observed blocker ID, including across a schema upgrade.

## 2. Review and reconciliation

Reuse the existing reviewer calls. Give reviewers relevant active records and relevant closed findings, with their IDs, evidence, and paths (bounded and scoped; prioritize assigned blockers and affected files, with cross-batch reconciliation handled by the host). Review existing assigned blockers before inventing new ones. A proposed finding can be new, reference an existing canonical finding, or explicitly challenge a closed finding. Require concrete evidence of the same failing behavior for a duplicate; same file or text similarity alone is insufficient.

The host must validate ID/reference existence and assignment/current-HEAD bindings, reject malformed references, retain independent mechanisms, and merge equivalent reports into the canonical record. Reuse existing exact-match deduplication for exact identities. Do not turn a title hash, fuzzy text match, or unsupported model assertion into an automatic resolution. If a match is uncertain, preserve the candidate as unresolved rather than silently suppressing a real defect; no additional model call is required for the normal path.

A closed finding may reopen when current-code evidence establishes a regression, or shows why the previous FIXED/REFUTED conclusion was wrong. Reuse its ID and retain the earlier resolution. Rewording a previously refuted claim, without evidence addressing the rebuttal, is not sufficient. A new independent defect must not be suppressed merely because it occurs near a closed one. Conflicting credible reports remain unresolved until reconciled. Never take worker prose as an authoritative resolution.

Use existing validated usable-batch verdicts for resolutions. Preserve conservative behavior for malformed, cancelled, stale, unassigned or partial results; they cannot silently close a blocker. Keep useful discovered blockers even if review coverage is incomplete.

## 3. Capacity and recovery

Separate per-run resource budgets from the durable finding ledger.

- Reconcile collected batch results and admissible current-HEAD resolutions before a final active-blocker count. Do not abort a run merely because the historical core-entry count or a provisional unresolved count crosses 40; intermediate publication must not force an early terminal verdict.
- Remove the permanent overflow latch from both planning and execution. A later authorized review or a new HEAD must be able to resume. Retry an interrupted or overflowed run with a full current-scope review unless an existing, valid incremental baseline is available. Previously unresolved records remain obligations until reverified.
- If a review completes with more than 40 genuine open findings, report CHANGES_REQUESTED with all findings, or an explicitly incomplete non-READY state if publication/coverage is incomplete. Do not impose a lifetime blocker limit. Keep existing bounded work per run; avoid unbounded automatic retries.
- Keep the ordinary single bot-authored conversation comment as the authoritative root and default presentation. Compact closed records and optional human-readable rendering first. Use actual serialized size (including the comment cap), not lifetime finding count, to decide if additional storage is needed.
- If necessary, add bounded bot-authored continuation comments for the ledger. The root references the authoritative page set (generation, scope/HEAD, IDs, counts and content digests); publish and verify pages before updating the root. Consumers validate the complete trusted set, reject missing/mismatched pages or aliases, and never infer READY from an incomplete ledger. Keep previous committed records available during publication failures. Prefer the simplest implementation satisfying these guarantees; no external database. Human display can summarize active findings and link to history; truncating display must not truncate authoritative state.
- If durable publication itself fails, expose the failure, preserve the last committed ledger and known findings wherever successfully persisted, and leave a recoverable non-READY status. A subsequent full review is required to recover unpersisted findings; never claim they were preserved if they were not.

## 4. Protocol and rollout

The v3 comment schema, MAX_FINDINGS validation and observed-ID continuity check cannot all be kept unchanged if history is separated or paged. Implement a versioned contract (v4 or a demonstrably backward-compatible equivalent); do not silently reinterpret v3.

Inventory consumers before selecting the wire representation. Update producer, validator, parser, fixtures, commit-status projection and any external consumer requiring observed-ID continuity. Accept valid existing v3 records as input and migrate them without losing IDs, dispositions or necessary evidence. Old consumers must not interpret an incomplete/new record as READY; coordinate rollout or keep a compatible producer path until consumers are upgraded. Keep the existing bot identity, repository/PR binding, exact HEAD and scope validation. The root is the only authoritative index, not arbitrary conversation prose.

For a legacy STOPPED/findings_overflow record, migrate all retained findings, explicitly record the previously omitted count and uncertainty, then review the actual current HEAD in full. The omitted entries must not be invented or assumed resolved. Normal authorized review/push must recover without manual deletion of the bot comment or a fake commit. Retire the overflow latch only with regression coverage.

## 5. Implementation boundaries

Expected touch points: `scripts/review-lite-output.mjs` (identity, reconciliation and lifecycle), `scripts/review-lite-contract.mjs` and shared contract (state, compatibility, rendering/validation), `scripts/review-lite.mjs` (progress, finalization, recovery), existing reviewer prompt and schema, fixtures and deterministic tests; add narrowly scoped persistence helpers only if needed. Update `docs/review-contract.md` and README for the final implemented contract, not before the implementation exists.

Start with deterministic host and contract changes. Keep model-side instructions limited to identity/evidence discipline. Preserve valid existing coverage and execution semantics unless a change is strictly necessary for this fix and explicitly documented. No unrelated provider/model experiments or broad architecture rewrite in this PR.

## 6. Acceptance tests

Use deterministic mocked executions and synthetic fixtures, not paid provider calls. Add a regression derived from #390's observed counts and failure modes; distinguish fixture assertions from independently verified SpinLab code defects.

- [ ] 26 closed + 14 active entries can accept additional findings and finish normally; closed records do not occupy active capacity.
- [ ] The same harmonic defect in three differently worded reports maps to one canonical live finding when equivalence is evidenced; independent defects in one file remain distinct. Previously issued IDs remain resolvable.
- [ ] A referenced existing active finding is updated, not appended; an exact re-report retains its stable ID. Bad/unknown/cyclic references cannot silently resolve findings.
- [ ] FIXED and REFUTED stay closed without new evidence; an evidenced regression or counterexample reopens the original ID, preserving history. Worker claims alone cannot do this.
- [ ] A provisional batch crosses the old 40-entry threshold, then a valid later verdict resolves blockers: no premature abort, and final verdict uses actual unresolved state. Vary batch completion order and conflicting claims.
- [ ] More than 40 genuine unresolved blockers are retained and cannot yield READY. Test actual serialized comment-size boundary, page completeness and missing/corrupt/stale/untrusted pages; a failed publish cannot produce a false PASS.
- [ ] A legacy v3 overflow state (40 retained, 2 omitted) recovers via the normal authorized same-HEAD review and via a later HEAD. Known history survives; missing coverage/omitted entries force full review, not invented resolutions.
- [ ] Invalid, partial, failed and cancelled model executions cannot close active findings. Preserve existing exact-HEAD/requirements, coverage and consumer safeguards.
- [ ] Migration/round-trip and consumer fixture tests preserve all previously observed IDs, including compacted closed entries and duplicate aliases. Existing v3 records remain readable; incompatible consumers fail closed.
- [ ] `npm test` and `npm run test:compat` pass; document any deliberately unchanged limits and external consumer rollout requirements.

Implementation is not included in this initial draft; tests have not been run. Before marking ready, replace the proposed design with the implemented contract and report verification at the exact HEAD.
