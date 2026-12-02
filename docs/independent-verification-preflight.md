# Independent verification research — phase 1 preflight (read-only)

Date: 2026-12-02. Base: `e5babc8` (research/independent-verification). No model session has been run; 0 of 24 allocated sessions used.

## Local native CLIs (non-interactive routes confirmed from `--help`, not yet exercised)
| CLI | Version | Non-interactive route | Isolation controls seen |
| --- | --- | --- | --- |
| OpenCode | 2.4.1 | `opencode run -m provider/model --format json --archived` | `--auto` is opt-in; background service vs `--standalone` private server |
| Codex | 0.172.0 | `codex exec --json -m <model> -s read-only` | `-s/--sandbox` policy |
| Claude Code | 2.1.334 | `claude -p --model <m> --bare --setting-sources ... --allowedTools/--disallowedTools` | note: interactive shell alias adds `--dangerously-skip-permissions`; research runs must call the binary directly, not the alias |
| Gemini | 0.46.0 | `gemini -p ... --approval-mode plan` (read-only) | `plan` mode, `-s` sandbox |

## OpenCode model/provider entitlement (updated after owner login)
- `opencode auth list` now shows an OpenCode (Personal) credential; `opencode models` lists `opencode-go/*` (deepseek-v4-pro, deepseek-v4.1-flash, glm-5.3, kimi-k3.1-pro, qwen3.8-max, ...). The credential was not read or printed.
- Overage: owner states Extra Usage is OFF in the console (owner-attested, not independently verifiable: no CLI/API exposes the toggle or balance). Per docs, with it off requests are blocked at the limit. Experiments use only `opencode-go/*`, never `opencode/*` (Zen pay-as-you-go).
- Usage meters: docs describe `https://opencode.ai/inference/go/v1/usage` (5h/weekly/monthly percent); the key is not in `auth.json`, so it was not queried; remaining limits are to be read from the console by the owner if needed.
- Smoke test (session 1 of 24): `opencode run -m opencode-go/deepseek-v4.1-flash --format json --archived` returned the expected text in ~1.4 s, reported cost 0. Noninteractive JSON route confirmed.

## Status
Go arms are unblocked. Next: freeze cases, rubric, holdout and session allocation before any review calls.
