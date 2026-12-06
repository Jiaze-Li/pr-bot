# PRBot V2 — Lite implementation brief

Status: implementation authorized by Jack, 2026-12-06; this draft is a work item, not a claim of implementation or validation.

Frozen authority: [Delivery #46](https://github.com/Jiaze-Li/agent-delivery/pull/46), merged as `20fba69c1fe3de96624fc3028f1ce1a7ad00d100`; [joint contract at reviewed HEAD cfa833c](https://github.com/Jiaze-Li/agent-delivery/blob/cfa833c13a7948d7caf2b5d29fc4facf711c5004/docs/verification-review-lite-design.md). PRBot baseline: `70069c66105d05020263a88e1f4edc8b0a7b93df`. **V2 is the product/architecture generation; the new wire contract is schema_version 3**, not the legacy schema_version 2.

## Goal

A small remote independent reviewer that maximizes useful risk reduction within bounded resources. Verification is the primary quality gate, owned by the delivery workflow and exercised by the project's native checks. PRBot is complementary, not a complete audit or test engine. Prioritize real consequences (silent incorrect results, data loss/corruption, irreversible actions, security, cascading failures, core requirement failures), not exhaustive findings or zero P3.

## Implement in this PR

- Implement the Lite entry point off the production path. Reuse trusted App identity, permissions, isolated snapshots and read-only tools, exact scope identity, cancellation and single-writer publication. Keep legacy behavior active with the selector empty. Do not change provider/model/effort/turn limits.
- Full-scope initial assignment; simple forward-delta re-review only from eligible trusted concluded full-coverage baseline. Keep open blockers; never inherit semantic coverage or impact proofs. Partial conclusion cannot become the next incremental baseline.
- Deterministic risk-tier packing: unresolved blocker paths, high-risk change features, other source, lower-priority material; larger diff first within tier. No model routing/classification or scoring engine. 10 files / 70,000 diff bytes per batch, 8 batches as a work budget, default parallelism 3, no new execution after 30 minutes, at most two executions per batch. Size alone never rejects a PR. Report unassigned and failed scope accurately, including oversized lines and paths; use full diff/source for targeted context.
- Valid partial conclusions are usable, not automatically retried. No usable result from any started batch is an error (except the legitimate no-reviewable-input case in the contract). At least one usable conclusion and no unresolved blocker can yield READY even if other batches failed or work remains unassigned. Clearly label partiality, failures, warnings and duration. Known unresolved blockers never pass; do not confuse execution failure with a negative review result.
- Implement v3 result producer, bounded comment serialization, current evidence block parser, deterministic diagnostic summaries and progress advisory at 10 minutes. Preserve unknown/malformed-claim guards, no disappearing blockers, scope checks and safe rollback/handoff policy specified in #46. Retain minimal normalization and one bounded fallback; no continuation, coverage ledger, impact-proof accounting, parking, lifetime budget counters or elaborate repair chains.
- Ship pinned v3 fixtures, offline replay/no-publication path, selector rules and tests per contract. No live selection yet; Delivery must support the new contract before any production pilot.

## Carry forward the three deferred P3s

Source: [review result](https://github.com/Jiaze-Li/agent-delivery/pull/46#issuecomment-7451792422) and [dispositions](https://github.com/Jiaze-Li/agent-delivery/pull/46#issuecomment-7451835239).

1. **F001 — partial READY:** fixture/tests must distinguish valid partial READY with failed/partial batches from contradictory `coverage.kind: full` with those counts. Producer in this PR; consumer acceptance test required in the subsequent Delivery PR.
2. **F002 — unusable primary STILL_OPEN vs usable fallback FIXED:** resolve by actual current-code evidence; do not let an unusable conclusion alone create an unresolvable false blocker, and do not let fallback erase a supported unresolved claim by omission or unsupported assertion. Define one deterministic conflict rule consistent with preserving known blockers, document it, and test both the valid resolution and the still-blocking counterexample. Do not assume usable fallback automatically overrides all earlier findings.
3. **F003 — stop codes:** deterministic cause mapping; pre-start deadline and identifiable job timeout use `time_limit`, exhausted/unusable executions use `execution_failed`; test precedence and cleanup publication. Unknown termination reason must not fabricate a timeout.

These are implementation clarifications, not a reopening of architecture design.

## Verification and acceptance

Use project-native offline tests, existing security/compatibility checks, exact-HEAD CI, and bounded independent code review under Deliver. Exercise all deterministic cases in joint contract §7.3, especially partial success, no usable conclusion, unresolved blocker in failed/unassigned scope, hollow partial declarations, scope changes, comment size/escaping and overflow, rollback/reset, v2 selector restrictions, incremental eligibility, priority and diagnostic visibility. Include large historical workloads (SpinLab #182, #171, #148 and Transport-all #6; ReviewLoop #4 where full diff is recoverable) or faithful offline fixtures: over-budget files must not cause preflight rejection. Report which inputs were reconstructed versus exact. Verify JSON escaping/serialized size with actual maximum-field fixtures, not arithmetic alone.

Measure core orchestration size against the frozen baseline (2,236 lines across six named files; target ≤1,118 for the Lite equivalent, count shared orchestration fairly). Legacy path remains until the authorized cleanup; do not hide removed mechanisms in renamed modules or create a second permanent system. Report exceptions with evidence rather than adding new layers to meet a numerical target.

No new verification framework, agent, stage, scoring system, project-specific adapter or orchestration layer. Delivery changes belong to the next PR: v3 consumption, existing evidence handoff/diagnostics, and Skill-level verification principles only; deterministic identity/status glue in code, project verification in each project. Do not transfer PRBot complexity into Deliver.

## Sequence and boundaries

1. This PR: implement V2 Lite, offline validation, Draft handoff. Keep selector empty and existing production path unchanged.
2. Separate agent-delivery PR: dual-schema consumer, evidence and handoff integration; test F001 on the consumer. Install compatible consumer before enabling Lite.
3. Isolated replay/live pilot with separately authorized model spend; assess actual risk reduction, partial limitations, time, STOPPED rate and costs under the frozen contract, including forced-partial pairs. No claim of equivalent quality before data.
4. Human accepts rollout; mechanical removal of old implementation and migration machinery only after the cleanup preconditions in #46 hold.

No paid model experiments, production switch, deployment, automatic Ready or merge authorized by this task. Report actual implemented behavior, verification and gaps at the exact HEAD. Preserve explicit human authorization for the next steps. No additional design review loop.
