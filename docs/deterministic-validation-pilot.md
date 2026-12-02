# Deterministic validation pilot: Transport-all historical refactor

## Decision
Adopt targeted deterministic correctness checks as a candidate project-level improvement, not as a replacement for independent review. Ruff F821/F823 is the simplest first candidate for Python projects based on this experiment. Pyright adds potentially useful diagnostics but requires project-specific triage. Keep Delivery and pr-bot production contracts unchanged pending a real workflow trial.

## Reproducible evidence
- Historical source: nbb2026/Transport-all before `6806f07289a5eaffcfe2f7ab9435760c9caa40ca`, after `702e2426a4400489de7b51ae0807b328e42c5bb6`.
- [Successful run 46833051143](https://github.com/Jiaze-Li/pr-bot/actions/runs/46833051143), [pinned workflow source](https://github.com/Jiaze-Li/pr-bot/blob/a91b7486c6a6505a8226da5c4c9398736eab9f6c/.github/workflows/deterministic-validation-pilot.yml).
- Python 3.11; Ruff 0.11.13, Pyright 1.1.402; static scan of transport/, Transport_PPMS.py and Other-files/. Ruff --isolated --no-cache --target-version py311 --select F821,F823. Pyright typeCheckingMode off with undefined/unbound/possibly-unbound variable rules enabled and missing-import/module-source diagnostics disabled.
- [First run 46832887360](https://github.com/Jiaze-Li/pr-bot/actions/runs/46832887360) failed while aggregating a diagnostic outside the checkout; it did not reach the new revision. Corrected the path filter and pinned Python 3.11 in the second run. No model calls, application imports, formal project tests or instruments. No target repository changes.

| Check | Old | New |
|---|---|---|
| Ruff F821/F823 | 0 diagnostics, exit 0 | 1 diagnostic, exit 1: transport/ppms/ui/theme.py:799 F821 Undefined name rows |
| Pyright | 5 in-scope diagnostics, exit 1 | 5 in-scope diagnostics, exit 1: includes theme.py:799 reportUnboundVariable rows is unbound |
| Targeted GT-06 AST literal invariant | line 5271: (SOUR:WAVE:ABOR, CURR 0, OUTP OFF), PASS | state.py line 75: (SOUR:WAVE:ABOR, OUTP OFF), FAIL |

Both analyzers detected GT-01 without a defect-specific rule. The pair of scans took roughly five seconds per revision on this runner (log timestamps, not isolated per-tool benchmarks). The GT-06 extractor intentionally encodes a known requirement and compares actual pinned literals; it is not blind defect discovery or proof of instrument runtime behavior. Other Pyright diagnostics have not been adjudicated as true defects. Equal diagnostic counts do not imply equivalent findings.

## Implications
- Historical PPMS CI builds/packages and runs offline tests on Linux and Windows, but does not use either static analyzer. Its custom undefined-constant test examines two entry files and uppercase names only, so it cannot cover the new lowercase variable defect in a migrated module.
- A narrowly selected static check is a concrete, low-maintenance complement to AI review. Start with existing correctness rules and check actual current baseline before gating, rather than adding style rules, a broad type-checking rollout, or another service.
- For semantic changes, use project-owned executable behavior contracts (e.g. mock instrument command traces, lifecycle/integration tests, test protection counterexamples). This pilot does not establish their blind detection rate or validate GT-03/04/07/08 on a full application.
- No general recall/precision estimate, no proof of production readiness or cost reduction across repositories, and no replacement/retirement decision for pr-bot. Next smallest trial: add a narrow correctness check to an authorized project PR and evaluate the actual baseline, new findings, execution time, and maintenance overhead. Respect the Transport-all rule that formal tests run only on GitHub Actions. No new framework.

The temporary research workflow is removed from the working branch after this report; its exact version remains in the branch history. Do not deploy it on main.
