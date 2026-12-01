// Maintenance only: never participates in a live review or changes repository Variables.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_OPENCODE_GO_MODEL, DEFAULT_MAX_OUTPUT_TOKENS, OPENCODE_GO_BASE_URL } from './deepseek-provider.mjs';

export const CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
export const BRANCH_PREFIX = 'automation/opencode-go/';
const SOURCE = 'scripts/deepseek-provider.mjs';

export function flashVersion(id) {
  const match = typeof id === 'string' && /^deepseek-v([1-9]\d{0,2}(?:\.(?:0|[1-9]\d{0,2})){0,2})-flash$/.exec(id);
  return match && match[0] === id ? [...match[1].split('.').map(Number), 0, 0].slice(0, 3) : null;
}

export function compareFlash(a, b) {
  const x = flashVersion(a), y = flashVersion(b);
  if (!x || !y) throw new Error('Expected a stable versioned DeepSeek Flash ID');
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const nonStable = m => [m.name, m.status].some(s => typeof s === 'string' && /\b(preview|alpha|beta|experimental|deprecated|rc)\b/i.test(s));
const positive = n => Number.isFinite(n) && n > 0;
const price = n => Number.isFinite(n) && n >= 0 ? n : null;

// Only display numeric quota data, never arbitrary catalog text in a PR or shell.
function quota(value) {
  if (value === null) return 'not specified';
  if (positive(value)) return String(value);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length && entries.length <= 10 && entries.every(([key, n]) => /^[a-zA-Z0-9_-]{1,32}$/.test(key) && positive(n))) {
      return entries.sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => key + ': ' + n).join(', ');
    }
  }
  return 'unknown';
}

function facts(m) {
  const cost = m?.cost?.text;
  return {
    input: price(cost?.input?.price), output: price(cost?.output?.price),
    cached: price(cost?.input?.cache?.read),
    context: positive(m?.limit?.context) ? m.limit.context : null,
    outputLimit: positive(m?.limit?.output) ? m.limit.output : null,
    quota: quota(m?.go?.monthly_usage),
    zdr: typeof m?.go?.zdr === 'boolean' ? String(m.go.zdr) : 'unknown',
    multipliers: m?.cost?.multipliers == null ? 'not listed' : 'present; inspect catalog',
  };
}

export function selectUpgrade(catalog, current = DEFAULT_OPENCODE_GO_MODEL) {
  if (!flashVersion(current)) throw new Error('The pinned default is not a stable DeepSeek Flash ID');
  if (catalog?.object !== 'list' || !Array.isArray(catalog.data)) throw new Error('Unexpected Go model catalog response');
  const models = catalog.data.filter(m => flashVersion(m?.id));
  if (new Set(models.map(m => m.id)).size !== models.length) throw new Error('Duplicate Flash IDs in Go catalog');
  const existing = models.find(m => m.id === current);
  const newer = models.filter(m => !nonStable(m) && compareFlash(m.id, current) > 0)
    .sort((a, b) => compareFlash(b.id, a.id));
  if (!newer.length) {
    if (!existing) throw new Error('Pinned Go model is missing and no newer stable Flash is listed');
    return null;
  }
  if (newer.length > 1 && compareFlash(newer[0].id, newer[1].id) === 0) throw new Error('Ambiguous newest Flash model IDs');
  const next = newer[0];
  const after = facts(next);
  const reasoning = next.capabilities?.reasoning;
  // Fail closed if required metadata is missing. Actual JSON/tool compatibility is tested before merge.
  if (next.type !== 'chat' || next.go?.training !== false ||
      next.capabilities?.tools?.supported !== true || reasoning?.supported !== true ||
      (Array.isArray(reasoning.effort) && !['low', 'high'].every(e => reasoning.effort.includes(e))) ||
      next.api?.['chat-completions']?.base_url !== OPENCODE_GO_BASE_URL ||
      !after.context || !(after.outputLimit >= DEFAULT_MAX_OUTPUT_TOKENS) ||
      after.input === null || after.output === null || after.quota === 'unknown') {
    throw new Error('Newest stable Flash lacks required Go, privacy, compatibility or cost metadata: ' + next.id);
  }
  return { current, candidate: next.id, before: facts(existing), after };
}

export function replaceDefault(source, current, candidate) {
  if (compareFlash(candidate, current) <= 0) throw new Error('Not an upgrade');
  const pattern = /^export const DEFAULT_OPENCODE_GO_MODEL = '[^'\r\n]+';$/gm;
  const matches = source.match(pattern);
  if (matches?.length !== 1 || matches[0] !== "export const DEFAULT_OPENCODE_GO_MODEL = '" + current + "';") {
    throw new Error('Pinned default changed or is not unique; refusing to edit');
  }
  return source.replace(pattern, "export const DEFAULT_OPENCODE_GO_MODEL = '" + candidate + "';");
}

export function proposalDisposition(prs, repo, candidate) {
  const branch = BRANCH_PREFIX + candidate;
  const ours = prs.filter(p => p.head?.repo?.full_name === repo && p.base?.ref === 'main');
  if (ours.some(p => p.head.ref === branch)) return 'already proposed';
  if (ours.some(p => p.state === 'open' && p.head.ref.startsWith(BRANCH_PREFIX))) return 'another upgrade is open';
  return null;
}

export function proposalBody(plan, branch) {
  const rows = [
    ['Input ($/1M tokens)', 'input'], ['Output ($/1M tokens)', 'output'],
    ['Cached input ($/1M tokens)', 'cached'], ['Context tokens', 'context'],
    ['Output tokens', 'outputLimit'], ['Monthly allowance (catalog plan values)', 'quota'],
    ['Zero data retention', 'zdr'], ['Price multipliers', 'multipliers'],
  ];
  const table = rows.map(([label, key]) =>
    '| ' + label + ' | ' + (plan.before[key] ?? 'unknown') + ' | ' + (plan.after[key] ?? 'unknown') + ' |').join('\n');
  return [
    'Automated maintenance proposal from the authenticated OpenCode Go catalog.',
    '', '**' + plan.current + ' → ' + plan.candidate + '**',
    '', '| Catalog metadata | Current | Candidate |', '| --- | --- | --- |', table,
    '', 'The candidate is a versioned stable Flash ID in the workspace catalog, declares tool calling and reasoning, uses the native Go Chat Completions endpoint, and is marked non-training. Catalog metadata is not proof of runtime compatibility or review quality.',
    '', 'Before merging:',
    '- [ ] Approve GitHub Actions runs if required, and pass npm test / npm run test:compat.',
    '- [ ] Manually run the existing Deterministic trigger and status tests workflow on branch ' + branch + ' with opencode_go_live enabled. Confirm the actual candidate passes the synthetic tool/JSON smoke.',
    '- [ ] Review the quota, privacy, context and price differences. Reconcile DEEPSEEK_*_PRICE_PER_MTOK Variables, including any price multipliers; these are nominal budget estimates, not actual bills.',
    '- [ ] Confirm DEEPSEEK_MODEL is unset if the default should take effect.',
    '', 'No auto-merge, runtime model discovery, fallback-policy change or repository Variable change.',
    '', 'Catalog: ' + CATALOG_URL, 'API documentation: https://opencode.ai/docs/console/api/models/',
  ].join('\n') + '\n';
}

export async function fetchCatalog(key, fetchImpl = fetch) {
  if (!key) throw new Error('OPENCODE_GO_API_KEY is required for the workspace-filtered catalog');
  const response = await fetchImpl(CATALOG_URL, {
    headers: { Authorization: 'Bearer ' + key, 'User-Agent': 'pr-bot/1.0', Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error('Go model catalog HTTP ' + response.status + ' (check Models Read permission)');
  return response.json();
}

const command = (exe, args) => execFileSync(exe, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }).trim();
const planPath = () => join(process.env.RUNNER_TEMP, 'opencode-go-upgrade.json');
const output = candidate => appendFileSync(process.env.GITHUB_OUTPUT, 'candidate=' + candidate + '\n');

async function plan() {
  if (process.env.DEEPSEEK_MODEL?.trim()) {
    console.log('Explicit DEEPSEEK_MODEL override; automatic default upgrade is paused.');
    output('');
    return;
  }
  const result = selectUpgrade(await fetchCatalog(process.env.OPENCODE_GO_API_KEY));
  if (!result) {
    console.log('No newer stable DeepSeek Flash in the workspace Go catalog.');
    output('');
    return;
  }
  writeFileSync(planPath(), JSON.stringify(result));
  const body = proposalBody(result, BRANCH_PREFIX + result.candidate);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  output(result.candidate);
}

function publish() {
  const plan = JSON.parse(readFileSync(planPath(), 'utf8'));
  if (plan.current !== DEFAULT_OPENCODE_GO_MODEL || compareFlash(plan.candidate, plan.current) <= 0) throw new Error('Stale or invalid upgrade plan');
  const repo = process.env.GITHUB_REPOSITORY;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('Invalid GITHUB_REPOSITORY');
  const branch = BRANCH_PREFIX + plan.candidate;
  const owner = repo.split('/')[0];
  const list = query => JSON.parse(command('gh', ['api', '--paginate', '--slurp', 'repos/' + repo + '/pulls?' + query])).flat();
  const old = list('state=all&base=main&per_page=100&head=' + encodeURIComponent(owner + ':' + branch));
  const open = list('state=open&base=main&per_page=100');
  const disposition = proposalDisposition([...old, ...open], repo, plan.candidate);
  if (disposition) { console.log(disposition + '; no changes.'); return; }

  const git = (...args) => command('git', args);
  const main = command('gh', ['api', 'repos/' + repo + '/git/ref/heads/main', '--jq', '.object.sha']);
  if (git('rev-parse', 'HEAD') !== main) { console.log('main moved; retry on the next scheduled check.'); return; }
  if (git('status', '--porcelain')) throw new Error('Updater requires a clean checkout');
  writeFileSync(SOURCE, replaceDefault(readFileSync(SOURCE, 'utf8'), plan.current, plan.candidate));
  git('config', '--local', 'user.name', 'github-actions[bot]');
  git('config', '--local', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('add', '--', SOURCE);
  git('commit', '-m', 'chore: update OpenCode Go Flash to ' + plan.candidate);
  command('gh', ['auth', 'setup-git', '--hostname', 'github.com']);
  const ref = 'refs/heads/' + branch;
  if (git('ls-remote', '--heads', 'origin', ref)) {
    // Recover a previous push followed by a failed PR creation; never overwrite a divergent branch.
    git('fetch', '--no-tags', 'origin', ref);
    if (git('rev-parse', 'HEAD^{tree}') !== git('rev-parse', 'FETCH_HEAD^{tree}')) {
      throw new Error('Existing automation branch differs; inspect/remove the orphan branch manually');
    }
  } else {
    // The empty expected SHA is a create-only lease: no existing branch can be overwritten.
    git('push', '--force-with-lease=' + ref + ':', 'origin', 'HEAD:' + ref);
  }
  const bodyPath = join(process.env.RUNNER_TEMP, 'opencode-go-upgrade.md');
  writeFileSync(bodyPath, proposalBody(plan, branch));
  console.log(command('gh', ['pr', 'create', '--repo', repo, '--base', 'main', '--head', branch,
    '--title', 'chore: update OpenCode Go Flash to ' + plan.candidate, '--body-file', bodyPath]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve().then(() => {
    if (process.argv[2] === 'plan') return plan();
    if (process.argv[2] === 'publish') return publish();
    throw new Error('Expected plan or publish');
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
