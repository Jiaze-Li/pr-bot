# pr-bot

Independent, static pull-request review for Jiaze-Li's repositories. One path for every non-draft PR.

## Use

Nothing to configure per PR. A review starts when a non-draft PR is opened, marked ready, reopened or pushed to. To make sure the current commit has a result (also to resume a stopped review), comment on the PR:

```
@jiaze-claude-review-bot review
```

You get one bot comment (the only record) and the `claude-review-bot/review` commit status:

| Status | Meaning |
| --- | --- |
| IN_PROGRESS | the current HEAD is being reviewed (bounded parallel batches within one workflow run) |
| CHANGES_REQUESTED | review concluded with unresolved P0/P1/P2: fix them and push once for incremental or full re-review |
| READY | the current commit is reviewed and has no unresolved P0/P1/P2 |
| STOPPED | automatic review stopped; the comment says why (`stop_code`) and what is unreviewed |

There is no round limit or lifetime attempt budget: every legal HEAD can be reviewed, and P3 never blocks. First review covers the PR in bounded risk-ordered batches (at most 8 batches, 16 executions per run); subsequent commits on the same merge-base and requirements may run an incremental review of only the changed files and open blockers. Mutable implementation/test reports in the PR body go between `<!-- pr-bot:report:begin -->` and `<!-- pr-bot:report:end -->`; only that region is ignored when computing the requirements digest. Details: [docs/review-contract.md](docs/review-contract.md).

## Layout

- `worker/` Cloudflare Worker: verifies the webhook signature and trigger permission, ignores drafts, dispatches `review.yml`.
- `.github/workflows/review.yml` the one review workflow (plan -> exact-HEAD checkout and safe snapshot -> run -> abort on failure/cancellation).
- `scripts/review.mjs` CLI entrypoint (`plan`, `run`, `abort`); `review-lite.mjs` orchestration; `review-lite-plan.mjs` batch packing & incremental scope; `review-lite-output.mjs` schema validation, repair & finding merge; `review-lite-contract.mjs` schema v3 contract; `model-provider.mjs` / `claude-provider.mjs` / `deepseek-provider.mjs` / `gemini-provider.mjs` model calls; `tool-gateway.mjs` read-only tools; `materialize-safe-tree.mjs` sanitized snapshot.

## Configuration

Secrets: `APP_PRIVATE_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `DEEPSEEK_API_KEY`, `OPENCODE_GO_API_KEY`, `GEMINI_API_KEY`, `CLOUDFLARE_*` (Worker deploy). Variables: `APP_ID`, optional `REQUIRE_STATUS_CHECK=true`, optional `REVIEW_MAX_TURNS` (14; 6 for DeepSeek on OpenCode Go; an explicit value applies to every provider), `REVIEW_MAX_BUDGET_USD` (0.5), `REVIEW_TIMEOUT_MS` (480000) per model execution. A repository can skip files with a `.reviewbotignore` read from the PR's base commit.

### Review concurrency

`REVIEW_PARALLELISM` is an optional repository Variable setting the maximum simultaneous batch executions **within one PR review workflow** (positive safe integer; defaults to `3`). Each workflow run allows up to `8` batches (`16` model executions including fallback) and a 30-minute wall-clock cap. This is not a global provider concurrency limit; separate PR workflows can overlap.

### Review model

The review runs one provider. An optional second provider replaces it only when the first fails to execute (HTTP error, timeout, turn/tool limit, unparseable or schema-invalid result). A result the model did produce is never re-rolled on another model, whatever it concludes.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REVIEW_PROVIDER` | `claude` | `claude`, `deepseek` or `gemini` |
| `REVIEW_FALLBACK_PROVIDER` | none | provider used only after an execution failure of the primary |
| `REVIEW_CLAUDE_MODEL` | `sonnet` | Claude model |
| `DEEPSEEK_MODEL` | Endpoint-dependent: `deepseek-flash` for DeepSeek directly; maintained `DEFAULT_OPENCODE_GO_MODEL` for OpenCode Go | Optional explicit model ID; overrides the endpoint default and pauses automatic Go model update proposals |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | any https OpenAI-compatible base URL (e.g. a gateway), so the endpoint can move |
| `DEEPSEEK_REASONING_EFFORT` | `high`; `low` on OpenCode Go | exploration thinking effort: `none`, `low`, `high`, `max` |
| `GEMINI_MODEL` | `gemini-flash-latest` | Gemini model |
| `GEMINI_THINKING_LEVEL` | `medium` | `minimal`, `low`, `medium`, `high` |

If DeepSeek output is truncated and still unusable after in-context recovery, the batch gets one fresh DeepSeek execution before Gemini fallback. Recovered fragments can supply findings but cannot certify coverage. HTTP failures and timeouts retain their normal handling. The retry counts toward the same 16 executions and cannot start after the 30-minute limit.

A provider that returns 402/quota/unavailable is not re-probed in the same run (at most one probe per provider per workflow run); a later trigger probes again, so recovery needs no fake commit or manual budget. All providers get the same prompt, the same Read/Glob/Grep gateway tools, the same result schema and the same validation. Each execution (primary, fallback, repair) logs one `lite_execution` JSON line: batch, attempt, turn/tool-call counts and stop reason; `ok` (adapter returned a result) versus `usable` (the host accepted it), `outcome` and fixed `rejection_codes`; error kind and `cancel_reason` (a cancelled run is not a timeout); duration, model ids, token counts, nominal cost with its source (an estimate, never a bill) and the slowest turn. `null` means not reported. The line never contains model output, prompts, tool results or provider error text.

Optional nominal prices per million tokens, used only for that diagnostics estimate: `DEEPSEEK_INPUT_PRICE_PER_MTOK`, `DEEPSEEK_OUTPUT_PRICE_PER_MTOK`, `DEEPSEEK_CACHED_INPUT_PRICE_PER_MTOK`, `GEMINI_INPUT_PRICE_PER_MTOK`, `GEMINI_OUTPUT_PRICE_PER_MTOK`, `GEMINI_CACHED_INPUT_PRICE_PER_MTOK`.

### OpenCode Go (optional DeepSeek gateway)

Use a Models-only workspace service account key in the `OPENCODE_GO_API_KEY` secret. Keep the original `DEEPSEEK_API_KEY`; the Go key is selected only for the exact Go subscription endpoint below, never for the direct API or another gateway. The same bounded DeepSeek execution loop, tools, schema, result validation apply. Go receives an explicit client User-Agent and one stable session ID per model execution. No extra provider or automatic paid fallback is introduced.

Before switching, use the existing **Deterministic trigger and status tests** workflow via Run workflow, on the trusted branch with this change, with `opencode_go_live` enabled. This opt-in test checks Go entitlement and performs one synthetic tool-calling/structured-output review. Ordinary tests never spend quota. Enable Global regions in the workspace privacy settings for DeepSeek, and disable Extra Usage if you want to avoid charges beyond the subscription. See [Go documentation](https://opencode.ai/docs/console/go/).

After the smoke passes and the change is merged, set:
- `REVIEW_PROVIDER=deepseek`
- `DEEPSEEK_BASE_URL=https://opencode.ai/inference/go/openai/v1`
- Leave `DEEPSEEK_MODEL` unset to use the maintained `DEFAULT_OPENCODE_GO_MODEL` in `scripts/deepseek-provider.mjs`; set it only to deliberately pin a different model.
- Leave `DEEPSEEK_REASONING_EFFORT` unset (`low` on this endpoint)

On exactly this endpoint DeepSeek reviews use the bounded strategy measured in `docs/experiments/local-review-strategy-round2-report.md`: `low` exploration effort, 6 total turns (4 exploration, 2 reserved for final output and repair), an appended diff-first / selective-tool instruction, and thinking disabled for every tool-disabled request (final, truncation recovery, format repair). `DEEPSEEK_REASONING_EFFORT` changes exploration only; `REVIEW_MAX_TURNS` changes the turn limit. The Gemini fallback keeps its own 14 turns and unchanged prompt. The evidence is a small local sample, so after merging, check 10-15 consecutive ordinary reviews (`lite_execution` log lines: usable rate, duration, thoughts tokens, fallback rate, `complete:false` rejections). To roll back the strategy, revert the commit that introduced it; it needs no variable change.

Recheck any configured `DEEPSEEK_*_PRICE_PER_MTOK` against Go's nominal model rates before switching; these are budget/diagnostic estimates, not the subscription's quota meter or actual bill. To roll back, restore the previous DeepSeek base URL, model and nominal prices. The provider and fallback rules remain unchanged.

#### Automatic Go Flash maintenance

The **Check OpenCode Go Flash updates** workflow queries the authenticated Go catalog daily at 02:37 UTC (10:37 Singapore time) and may propose a newer stable version of DeepSeek Flash. It uses the existing Models-only Go secret for metadata, consumes no inference quota, and changes only the default model constant in a proposed PR. One open upgrade at a time; a closed/rejected version is not repeatedly proposed. A missing key, catalog failure, missing required compatibility metadata or incompatible model fails the maintenance check without affecting live reviews. An explicit `DEEPSEEK_MODEL` override pauses the updater. No model switch occurs before manual merge; OpenCode's changes behind the same model ID remain outside the bot's control.

Use [Actions settings](https://github.com/Jiaze-Li/pr-bot/settings/actions) to allow GitHub Actions to create pull requests if not already allowed. The updater uses only its job-scoped contents/pull-requests write permissions; no new PAT or GitHub App permissions. GitHub may require a maintainer to approve CI runs on an Actions-created PR. If the reviewer does not start automatically, use the normal authorized review comment. The existing `opencode_go_live` manual smoke test must pass on the proposed branch before merge. The PR includes catalog price and allowance comparison; reconcile nominal price Variables manually.

The maintenance workflow runs only on main, including its manual **Run workflow** entry (dry-run by default). Disable the workflow to stop scheduled discovery. See [model list API](https://opencode.ai/docs/console/api/models/).

Production stays on Claude until `REVIEW_PROVIDER` is set deliberately; there is no runtime automatic model selection.

## Develop

```
npm ci --legacy-peer-deps && npm test && npm run test:compat
npm run review:fixtures   # regenerate tests/fixtures/review-contract.json
RUN_LIVE_PROVIDER_TESTS=1 DEEPSEEK_API_KEY=... GEMINI_API_KEY=... node --test tests/provider-live.test.mjs
```
