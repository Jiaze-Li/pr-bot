// Single PR review CLI entrypoint: routes plan, run, and abort to the sole v3 review engine.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createGithubClient } from './shared-github.mjs';
import { abortLiteReview, createLiteProvider, loadLiteContext, planLiteReview, runLiteReview } from './review-lite.mjs';

export { createGithubClient };

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

export async function routeReviewCommand({
  mode = 'run', env = process.env, github, createLiteProv = createLiteProvider,
  loadLiteCtx = null, now = () => Date.now(), log = console.log,
} = {}) {
  if (mode === 'plan') {
    const outcome = await planLiteReview({ env, github, log });
    return { action: outcome.action, run: outcome.run, revisionBase: outcome.revisionBase ?? null };
  }
  if (mode === 'abort') {
    const reason = env.WORKFLOW_OUTCOME === 'cancelled' ? 'workflow cancelled' : 'workflow failed before completion';
    return abortLiteReview({ env, github, reason, now, log });
  }
  if (mode !== 'run') throw new Error(`Unknown review mode: ${mode}`);
  const provider = await createLiteProv({ env });
  return runLiteReview({
    env, github, provider, loadCtx: loadLiteCtx ?? (() => loadLiteContext({ contextRoot: provider.contextRoot })), now, log,
  });
}

async function main() {
  const mode = process.argv[2] ?? 'run';
  const env = process.env;
  for (const key of ['TARGET_REPO', 'PR_NUMBER', 'HEAD_SHA', 'GH_TOKEN']) {
    if (!env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.TARGET_REPO)) throw new Error('Invalid TARGET_REPO');
  const github = createGithubClient({ token: env.GH_TOKEN, statusToken: env.STATUS_TOKEN ?? '', target: env.TARGET_REPO, prNumber: env.PR_NUMBER, env });
  const outcome = await routeReviewCommand({ mode, env, github });
  if (mode === 'plan') {
    setOutput('action', outcome.action ?? 'skip');
    setOutput('run', outcome.run ? 'true' : 'false');
    setOutput('revision_base', outcome.revisionBase ?? '');
    return;
  }
  if (mode === 'abort') {
    console.log(`abort: ${outcome.action}`);
    return;
  }
  console.log(`review finished: ${outcome.action}${outcome.state ? ` -> ${outcome.state.status}` : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
