import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_OPENCODE_GO_MODEL, OPENCODE_GO_BASE_URL } from '../scripts/deepseek-provider.mjs';
import { CATALOG_URL, BRANCH_PREFIX, flashVersion, compareFlash, selectUpgrade, replaceDefault, proposalDisposition, proposalBody, fetchCatalog } from '../scripts/update-opencode-model.mjs';

const CURRENT = 'deepseek-v4.1-flash';
const NEXT = 'deepseek-v4.2-flash';
const model = (id, changes = {}) => ({
  id, object: 'model', type: 'chat', name: id,
  capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high'] } },
  limit: { context: 1_000_000, output: 65_536 },
  api: { 'chat-completions': { base_url: OPENCODE_GO_BASE_URL } },
  cost: { text: { input: { price: 0.3, cache: { read: 0.006 } }, output: { price: 1.2 } } },
  go: { training: false, zdr: false, monthly_usage: { go: 100, go_plus: 400 } },
  ...changes,
});
const catalog = (...data) => ({ object: 'list', data });

test('numeric versions, including a new major version, never compare lexically', () => {
  assert.ok(compareFlash('deepseek-v4.10-flash', NEXT) > 0);
  assert.ok(compareFlash('deepseek-v5-flash', 'deepseek-v4.99-flash') > 0);
  assert.equal(compareFlash('deepseek-v5-flash', 'deepseek-v5.0-flash'), 0);
  for (const id of ['deepseek-v4.2-pro', 'deepseek-v4.2-flash-preview', 'deepseek-flash-latest', 'deepseek-v04.2-flash', 'deepseek-v4.2-flash\n']) {
    assert.equal(flashVersion(id), null, id);
  }
});

test('only the newest stable Flash in the Go catalog is proposed', () => {
  assert.equal(selectUpgrade(catalog(model(CURRENT)), CURRENT), null);
  assert.equal(selectUpgrade(catalog(model(CURRENT), model('deepseek-v4.0-flash')), CURRENT), null);
  const p = selectUpgrade(catalog(model(CURRENT), model(NEXT),
    model('deepseek-v5-flash', { name: 'DeepSeek V5 Flash Preview' }),
    model('deepseek-v6-pro'), model('deepseek-v4.10-flash')), CURRENT);
  assert.equal(p.candidate, 'deepseek-v4.10-flash');
  assert.equal(p.before.quota, 'go: 100, go_plus: 400');
  assert.equal(p.after.input, 0.3);
});

test('retired current model can be replaced, but absence without replacement is a failure', () => {
  assert.equal(selectUpgrade(catalog(model(NEXT)), CURRENT).candidate, NEXT);
  assert.throws(() => selectUpgrade(catalog(model('deepseek-v4.0-flash')), CURRENT), /missing/);
  assert.throws(() => selectUpgrade({}, CURRENT), /Unexpected/);
  assert.throws(() => selectUpgrade(catalog(model(CURRENT), model(NEXT), model(NEXT)), CURRENT), /Duplicate/);
  assert.throws(() => selectUpgrade(catalog(model(CURRENT), model('deepseek-v5-flash'), model('deepseek-v5.0-flash')), CURRENT), /Ambiguous/);
});

test('incomplete, incompatible or training metadata cannot silently propose an older model', () => {
  for (const changes of [
    { type: 'embedding' }, { capabilities: {} },
    { go: { training: true, monthly_usage: 100 } }, { go: { monthly_usage: 100 } },
    { go: { training: false } }, { cost: {} },
    { api: {} }, { limit: { context: 100_000, output: 100 } },
    { capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['medium'] } } },
  ]) {
    assert.throws(() => selectUpgrade(catalog(model(CURRENT), model(NEXT), model('deepseek-v5-flash', changes)), CURRENT), /metadata/);
  }
});

test('patch changes exactly the source-of-truth default and refuses stale or duplicate definitions', () => {
  const source = "export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';\nexport const DEFAULT_OPENCODE_GO_MODEL = '" + CURRENT + "';\n";
  assert.equal(replaceDefault(source, CURRENT, NEXT), source.replace(CURRENT, NEXT));
  assert.throws(() => replaceDefault(source + source, CURRENT, NEXT), /unique/);
  assert.throws(() => replaceDefault(source, NEXT, 'deepseek-v5-flash'), /changed/);
  assert.throws(() => replaceDefault(source, CURRENT, 'deepseek-v4.0-flash'), /Not an upgrade/);
  assert.ok(flashVersion(DEFAULT_OPENCODE_GO_MODEL), 'real default remains a versioned stable Flash');
});

test('all-state same-version deduplication and one open upgrade; unrelated repositories do not block', () => {
  const repo = 'example/pr-bot';
  const pr = (id, state, full_name = repo) => ({ state, head: { ref: BRANCH_PREFIX + id, repo: { full_name } }, base: { ref: 'main' } });
  for (const state of ['open', 'closed']) assert.equal(proposalDisposition([pr(NEXT, state)], repo, NEXT), 'already proposed');
  assert.equal(proposalDisposition([pr('deepseek-v4.3-flash', 'open')], repo, NEXT), 'another upgrade is open');
  assert.equal(proposalDisposition([pr('deepseek-v4.3-flash', 'closed'), pr(NEXT, 'open', 'other/pr-bot')], repo, NEXT), null);
});

test('proposal reports old/new quota and price, manual verification, and does not embed arbitrary catalog text', () => {
  const p = selectUpgrade(catalog(model(CURRENT), model(NEXT, {
    cost: { text: { input: { price: 0.6 }, output: { price: 2.4 } } },
    go: { training: false, zdr: true, monthly_usage: { go: 50 } },
    description: 'UNTRUSTED_EXTERNAL_INSTRUCTION',
  })), CURRENT);
  const body = proposalBody(p, BRANCH_PREFIX + NEXT);
  assert.match(body, /\| Input \(\$\/1M tokens\) \| 0\.3 \| 0\.6 \|/);
  assert.match(body, /go: 100, go_plus: 400 \| go: 50/);
  assert.match(body, /opencode_go_live/);
  assert.match(body, /DEEPSEEK_\*_PRICE_PER_MTOK/);
  assert.doesNotMatch(body, /UNTRUSTED_EXTERNAL_INSTRUCTION/);
});

test('catalog request is authenticated and fixed to the Go URL, errors fail closed', async () => {
  const data = catalog(model(CURRENT));
  const result = await fetchCatalog('test-key', async (url, options) => {
    assert.equal(url, CATALOG_URL);
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => data };
  });
  assert.equal(result, data);
  await assert.rejects(fetchCatalog('', () => assert.fail('must not call API')), /required/);
  await assert.rejects(fetchCatalog('test-key', async () => ({ ok: false, status: 403 })), /403/);
  await assert.rejects(fetchCatalog('test-key', async () => { throw new Error('network failed'); }), /network failed/);
});
