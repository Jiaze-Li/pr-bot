# Independent verification research — phase 1 preflight (read-only)

Date: 2026-12-02. Base: `e5babc8` (research/independent-verification). No model session has been run; 0 of 24 allocated sessions used.

## Local native CLIs (non-interactive routes confirmed from `--help`, not yet exercised)
| CLI | Version | Non-interactive route | Isolation controls seen |
| --- | --- | --- | --- |
| OpenCode | 2.4.1 | `opencode run -m provider/model --format json --archived` | `--auto` is opt-in; background service vs `--standalone` private server |
| Codex | 0.172.0 | `codex exec --json -m <model> -s read-only` | `-s/--sandbox` policy |
| Claude Code | 2.1.334 | `claude -p --model <m> --bare --setting-sources ... --allowedTools/--disallowedTools` | note: interactive shell alias adds `--dangerously-skip-permissions`; research runs must call the binary directly, not the alias |
| Gemini | 0.46.0 | `gemini -p ... --approval-mode plan` (read-only) | `plan` mode, `-s` sandbox |

## OpenCode model/provider entitlement
- Stored credentials (`opencode auth list`): GitHub Copilot (OAuth), OpenAI (OAuth). **No OpenCode Go credential is stored.**
- `opencode models` lists no Go-provider models and no DeepSeek model other than `opencode/deepseek-v4.1-flash-free` (free tier, not Go). Kimi appears only through GitHub Copilot.
- Consequence: the "OpenCode + Go DeepSeek" arm cannot run today. Its entitlement, remaining limit and Extra-Usage (overage) setting are **unverified**, so per the brief live Go calls are stopped. Nothing was logged in, no config was changed, no secret was read or printed.

## What this blocks and what it does not
- Blocked: Go DeepSeek static arm, Go DeepSeek active-verification arm, Claude Code + Go API arm, and the parallel test for those arms.
- Not blocked: offline freezing of cases/rubric/allocation; strong native reference arms through existing Codex / Claude / Gemini subscriptions (still subject to quota confirmation before use); OpenCode via the already-stored OpenAI/Copilot OAuth only if the user accepts that those entitlements are "existing subscription" (not assumed here).

## Decision needed from the owner
Either (a) log in to OpenCode Go yourself and confirm Extra Usage is off (or cannot charge), after which the Go arms proceed; or (b) tell us to substitute an already-authorized model (e.g. a Copilot- or OpenAI-routed cheaper model) as the "weak model", which changes the research question from Go DeepSeek to that model.
