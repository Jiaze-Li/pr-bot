# Provenance of the capability-decomposition pilot run

| Item | Value |
| --- | --- |
| GitHub Actions run | [46785693860](https://github.com/Jiaze-Li/pr-bot/actions/runs/46785693860), conclusion success, 2026-12-02 01:15:06Z to 02:05:12Z |
| Expired-prone artifact | `capability-diagnosis-15-executions`, Artifact ID 15560923611 (copied byte for byte into `raw/`) |
| Experiment code checked out and executed | `d6070a8ee7773206d5e386a5c8e357f5d4e22339` (`benchmark/capability-decomposition/diagnose.mjs`, `frozen.json`, `ground-truth.json`) |
| Workflow definition dispatched (run `headSha`) | `cf58899b8af6df4eb6bf29f672acf98bdb0986e8` (temporary `pilot_capability` job in `provider-live.yml`; introduced by `edb2c69`, input added by `cf58899`; an unused standalone attempt `3003aaa` was never dispatchable) |
| Temporary workflow removed | `dfb6a30` |
| Archived tree | the commit that adds this directory on the archive branch contains all of the above |
| Transport-all case | `Jiaze-Li/Transport-all@702e2426a4400489de7b51ae0807b328e42c5bb6` (base `6806f07289a5eaffcfe2f7ab9435760c9caa40ca`) |
| pr-bot cases | #119 `21c594b..7d0c5b2`, #137 `ea9f13a..b20ac49`; production baseline `main@6d05305` |
| Environment | `ubuntu-latest` (ubuntu-26.04, runner 2.338.2), Node 22 in the run (`actions/setup-node@v6`), `npm ci --omit=dev`; local preflight re-run used Node 26.13.1 |
| Model and limits | `deepseek-v4.1-flash`, effort high, 14 turns, 480 s, 0.50 USD nominal cap, no fallback, no retry; prices from repository Variables (input 0.3, output 1.2, cached input 0.006 USD per Mtok) |
| Result | 15 of 15 executions, no stop, known nominal cost 0.8256 USD |

Files: `raw/` (15 `exec-*.json`, `blind-results.json`, `unblind-key.json`, `proposition-verdicts.json`, `evidence-delivery.json`, `run-summary.json`), `run-meta.json` and `actions-log.txt` (Actions log; secrets are masked by GitHub), `preflight-local-rerun.json` (preflight was run inside the workflow with output discarded; this is a local re-run of the same command on the same pinned inputs, `ok: true`), `SCORING.md` (original independent scoring and unblinding).

Reproduce offline: `git worktree add --detach <dir> <archive-commit>`, then `node benchmark/capability-decomposition/diagnose.mjs preflight --transport <Transport-all checkout at 702e242> --work <dir>`. A new live run needs a fresh approval.
