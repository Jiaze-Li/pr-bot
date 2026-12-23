// Provider-level tests for DeepSeek and Gemini: multi-turn tool calling, thinking mode, structured output, usage and
// error classification. No network and no real model: fetch is scripted, the tool gateway is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadOnlyToolGateway } from '../scripts/tool-gateway.mjs';
import { runDeepSeek, deepseekBaseUrl, deepseekModel, OPENCODE_GO_BASE_URL, DEFAULT_OPENCODE_GO_MODEL, schemaInstruction } from '../scripts/deepseek-provider.mjs';
import { LITE_RESULT_SCHEMA } from '../scripts/review-lite-output.mjs';
import { providerCredentialProblem } from '../scripts/model-provider.mjs';
import { runGemini, toGeminiJsonSchema, geminiBaseUrl } from '../scripts/gemini-provider.mjs';
import { explorationDeadline, lengthRepairPlan, validateResult } from '../scripts/provider-common.mjs';

const RESULT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 4000 },
    findings: {
      type: 'array', maxItems: 20,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          path: { type: 'string', minLength: 1, maxLength: 1000 },
          failure_path: { type: 'string', maxLength: 600 },
        },
        required: ['severity', 'title', 'path', 'failure_path'],
      },
    },
    prior_findings: {
      type: 'array', maxItems: 40,
      items: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' }, verification: { type: 'string', enum: ['FIXED', 'STILL_OPEN', 'UNCERTAIN'] }, evidence: { type: 'string', maxLength: 400 } },
        required: ['id', 'verification', 'evidence'],
      },
    },
    coverage: {
      type: 'object', additionalProperties: false,
      properties: {
        complete: { type: 'boolean' },
        reviewedPaths: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 1000 } },
        unreviewedPaths: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 1000 } },
        note: { type: 'string', maxLength: 300 },
      },
      required: ['complete', 'reviewedPaths', 'unreviewedPaths'],
    },
  },
  required: ['findings', 'coverage'],
};

const REVISION_RESULT_SCHEMA = {
  ...RESULT_SCHEMA,
  properties: { ...RESULT_SCHEMA.properties, revision_impact: { type: 'object', additionalProperties: false,
    properties: { reuse_safe: { type: 'boolean' }, scope: { type: 'string', enum: ['local', 'cross_file', 'uncertain'] }, evidence: { type: 'string', minLength: 1, maxLength: 600 }, checked_paths: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 1000 } } },
    required: ['reuse_safe', 'scope', 'evidence', 'checked_paths'] } },
  required: [...RESULT_SCHEMA.required, 'revision_impact'],
};

const VALID = {
  summary: 'One file reviewed; the retry path is correct.',
  findings: [],
  prior_findings: [],
  coverage: { complete: true, reviewedPaths: ['src/a.js'], unreviewedPaths: [], note: '' },
};

function gateway() {
  const calls = [];
  return {
    calls,
    history: [],
    getToolDeclarations: () => ReadOnlyToolGateway.getToolDeclarations(),
    runExclusive: (fn) => fn(),
    async executeTool(name, input) {
      calls.push({ name, input });
      return { ok: true, content: `[lines=3]\n1: content of ${input.file_path ?? input.pattern}` };
    },
  };
}

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

// Every request is recorded, then answered by the next scripted step.
function scriptedFetch(steps) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, redirect: init.redirect, body });
    const step = steps.shift();
    if (!step) throw new Error('unexpected extra provider request');
    return typeof step === 'function' ? step(body, calls) : step;
  };
  fn.calls = calls;
  return fn;
}

const deepseekReply = ({ content = '', toolCalls = null, reasoning = null, usage = {}, finish = null, model = 'deepseek-flash' }) => response({
  model,
  choices: [{
    finish_reason: finish ?? (toolCalls ? 'tool_calls' : 'stop'),
    message: {
      role: 'assistant', content,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    },
  }],
  usage,
});

const env = { DEEPSEEK_API_KEY: 'ds-key' };

// ---------------------------------------------------------------- DeepSeek

test('DeepSeek: multi-turn tool calling with thinking mode echoes reasoning_content and passes real tool results', async () => {
  const gw = gateway();
  const fetchImpl = scriptedFetch([
    deepseekReply({
      reasoning: 'I need the file first.',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 40, completion_tokens_details: { reasoning_tokens: 12 } },
    }),
    deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 } }),
  ]);

  const outcome = await runDeepSeek({ prompt: 'review this', schema: RESULT_SCHEMA, toolGateway: gw, env, fetchImpl, maxTurns: 14 });

  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(outcome.structured, VALID);
  assert.deepEqual(gw.calls, [{ name: 'Read', input: { file_path: 'src/a.js' } }], 'the tool runs through the host gateway');

  const first = fetchImpl.calls[0];
  assert.equal(first.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(first.headers.Authorization, 'Bearer ds-key');
  assert.equal(first.headers['x-opencode-session'], undefined);
  assert.equal(first.headers['User-Agent'], undefined);
  assert.deepEqual(first.body.thinking, { type: 'enabled' }, 'thinking mode is on by default');
  assert.equal(first.body.reasoning_effort, 'high');
  assert.equal(first.body.tools.length, 3, 'only the gateway tools are declared');
  assert.deepEqual(first.body.tools.map((t) => t.function.name).sort(), ['Glob', 'Grep', 'Read']);
  assert.ok(first.body.messages[0].content.includes('JSON Schema'), 'the schema is stated for json_object output');

  const second = fetchImpl.calls[1].body.messages;
  assert.equal(second.at(-2).role, 'assistant');
  assert.equal(second.at(-2).reasoning_content, 'I need the file first.', 'reasoning_content must be echoed back with tools present');
  assert.equal(second.at(-1).role, 'tool');
  assert.equal(second.at(-1).tool_call_id, 'call_1');
  assert.match(second.at(-1).content, /content of src\/a\.js/);

  assert.equal(outcome.meta.provider, 'deepseek');
  assert.equal(outcome.meta.num_turns, 2);
  assert.equal(outcome.meta.exploration_stop_reason, 'voluntary');
  assert.equal(outcome.meta.tool_calls, 1);
  assert.equal(outcome.meta.input_tokens, 300);
  assert.equal(outcome.meta.output_tokens, 70);
  assert.equal(outcome.meta.cache_read_input_tokens, 40);
  assert.equal(outcome.meta.thoughts_tokens, 12);
  assert.equal(outcome.meta.cost_usd_nominal, null, 'without configured prices the cost is unknown, not zero');
  assert.equal(outcome.meta.cost_source, 'unknown');
});

test('DeepSeek: a prose answer is followed by one tool-disabled json_object request, preserving reasoning', async () => {
  const fetchImpl = scriptedFetch([
    deepseekReply({ content: 'I looked at the change and it seems fine.', reasoning: 'reasoning text' }),
    deepseekReply({ content: JSON.stringify(VALID) }),
  ]);
  const outcome = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl });
  assert.equal(outcome.ok, true, outcome.error);
  const final = fetchImpl.calls[1].body;
  assert.deepEqual(final.response_format, { type: 'json_object' });
  assert.equal(final.tool_choice, 'none', 'the structured turn cannot call tools');
  assert.equal(final.reasoning_effort, 'low');
  assert.equal(outcome.meta.final_effort, 'low');
  assert.equal(outcome.meta.finish_reason, 'stop');
  assert.equal(final.tools.length, 3, 'retain declarations to preserve DeepSeek reasoning context');
  assert.equal(final.messages.find((m) => m.role === 'assistant').reasoning_content, 'reasoning text');
  assert.match(final.messages.at(-1).content, /final review/);
});

test('DeepSeek: output that does not match the review schema is a malformed failure, never credited', async () => {
  const fetchImpl = scriptedFetch([
    deepseekReply({ content: '{"summary":"x","findings":[],"prior_findings":[],"coverage":{"complete":true}}' }),
    deepseekReply({ content: '{"summary":"x"}' }),
  ]);
  const outcome = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.errorKind, 'malformed');
  assert.match(outcome.error, /schema/);
});

test('DeepSeek: HTTP errors are classified and never retried inside the provider', async () => {
  for (const [status, kind] of [[401, 'config'], [404, 'config'], [402, 'unavailable'], [429, 'unavailable'], [503, 'unavailable'], [400, 'execution']]) {
    const fetchImpl = scriptedFetch([response('nope', status)]);
    const outcome = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl });
    assert.equal(outcome.ok, false, `HTTP ${status}`);
    assert.equal(outcome.errorKind, kind, `HTTP ${status}`);
    assert.equal(fetchImpl.calls.length, 1, `HTTP ${status} must not be retried internally`);
    assert.equal(outcome.meta.provider, 'deepseek');
  }
});

test('DeepSeek: a missing key or an unsafe base URL fails before any request', async () => {
  const noKey = scriptedFetch([]);
  const a = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: {}, fetchImpl: noKey });
  assert.equal(a.errorKind, 'config');
  assert.match(a.error, /DEEPSEEK_API_KEY/);
  assert.equal(noKey.calls.length, 0);

  const insecure = scriptedFetch([]);
  const b = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: 'http://api.deepseek.com' }, fetchImpl: insecure });
  assert.equal(b.errorKind, 'config');
  assert.equal(insecure.calls.length, 0);
});

test('DeepSeek: the base URL, model and effort are configuration, so the endpoint can move later', async () => {
  const fetchImpl = scriptedFetch([deepseekReply({ content: JSON.stringify(VALID) })]);
  const outcome = await runDeepSeek({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), fetchImpl,
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: 'https://opencode.example/api/', DEEPSEEK_MODEL: 'other-model', DEEPSEEK_REASONING_EFFORT: 'max' },
  });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(fetchImpl.calls[0].url, 'https://opencode.example/api/chat/completions');
  assert.equal(fetchImpl.calls[0].body.model, 'other-model');
  assert.equal(fetchImpl.calls[0].body.reasoning_effort, 'max');
  assert.equal(deepseekBaseUrl({}), 'https://api.deepseek.com');
});

test('OpenCode Go: exact subscription endpoint selects only its key and keeps one session across a review', async () => {
  const goEnv = { DEEPSEEK_API_KEY: 'ds-key', OPENCODE_GO_API_KEY: 'go-key', DEEPSEEK_BASE_URL: OPENCODE_GO_BASE_URL + '/' };
  assert.equal(providerCredentialProblem('deepseek', goEnv), null);
  assert.equal(deepseekModel(goEnv), DEFAULT_OPENCODE_GO_MODEL);
  const fetchImpl = scriptedFetch([
    deepseekReply({
      reasoning: 'Read the file before deciding.',
      toolCalls: [{ id: 'call_go', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }],
    }),
    deepseekReply({ content: 'Now return a structured result.', reasoning: 'Read complete.' }),
    deepseekReply({ content: JSON.stringify(VALID) }),
    deepseekReply({ content: JSON.stringify(VALID) }),
  ]);
  const run = () => runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: goEnv, fetchImpl });
  assert.equal((await run()).ok, true);
  assert.equal((await run()).ok, true);
  assert.equal(fetchImpl.calls.length, 4);
  const [first, second, final, next] = fetchImpl.calls;
  for (const call of fetchImpl.calls) {
    assert.equal(call.url, OPENCODE_GO_BASE_URL + '/chat/completions');
    assert.equal(call.headers.Authorization, 'Bearer go-key');
    assert.equal(call.headers['User-Agent'], 'pr-bot/1.0');
    assert.ok(call.headers['x-opencode-session']);
    assert.equal(call.body.model, DEFAULT_OPENCODE_GO_MODEL);
    assert.equal(call.redirect, 'error');
  }
  assert.equal(first.headers['x-opencode-session'], second.headers['x-opencode-session']);
  assert.equal(first.headers['x-opencode-session'], final.headers['x-opencode-session']);
  assert.notEqual(first.headers['x-opencode-session'], next.headers['x-opencode-session']);
  assert.equal(second.body.messages.at(-2).reasoning_content, 'Read the file before deciding.');
  assert.equal(final.body.response_format.type, 'json_object');
});

test('OpenCode Go: missing or mismatched endpoint credential fails without a network request', async () => {
  const fetchImpl = scriptedFetch([]);
  for (const [testEnv, missing] of [
    [{ DEEPSEEK_BASE_URL: OPENCODE_GO_BASE_URL, DEEPSEEK_API_KEY: 'ds-key' }, 'OPENCODE_GO_API_KEY'],
    [{ DEEPSEEK_BASE_URL: 'https://opencode.ai.example/inference/go/openai/v1', OPENCODE_GO_API_KEY: 'go-key' }, 'DEEPSEEK_API_KEY'],
    [{ OPENCODE_GO_API_KEY: 'go-key' }, 'DEEPSEEK_API_KEY'],
  ]) {
    assert.match(providerCredentialProblem('deepseek', testEnv), new RegExp(missing));
    const result = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: testEnv, fetchImpl });
    assert.equal(result.errorKind, 'config');
    assert.match(result.error, new RegExp(missing));
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('DeepSeek: configured prices turn usage into a nominal cost estimate', async () => {
  const fetchImpl = scriptedFetch([deepseekReply({
    content: JSON.stringify(VALID),
    usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000, total_tokens: 1_500_000, prompt_cache_hit_tokens: 0 },
  })]);
  const outcome = await runDeepSeek({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), fetchImpl,
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.28', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.42' },
  });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.meta.cost_source, 'configured-prices');
  assert.equal(Math.round(outcome.meta.cost_usd_nominal * 1000) / 1000, 0.49);
});

test('DeepSeek: reasoning_tokens inside completion_tokens are not double-counted in cost or budget cap', async () => {
  const fetchImpl = scriptedFetch([deepseekReply({
    content: JSON.stringify(VALID),
    usage: {
      prompt_tokens: 1_000_000,
      completion_tokens: 500_000,
      total_tokens: 1_500_000,
      prompt_cache_hit_tokens: 0,
      completion_tokens_details: { reasoning_tokens: 400_000 },
    },
  })]);
  const outcome = await runDeepSeek({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), fetchImpl, maxBudgetUsd: 0.55,
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.28', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.42' },
  });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.meta.output_tokens, 500_000);
  assert.equal(outcome.meta.thoughts_tokens, 400_000);
  assert.equal(outcome.meta.over_budget, false);
  // 1.0M * 0.28 + 0.5M * 0.42 = 0.49 (double-counting reasoning_tokens would yield 0.658 > 0.55).
  assert.equal(Math.round(outcome.meta.cost_usd_nominal * 1000) / 1000, 0.49);

  // Stage B also checks the cumulative budget without double-counting reasoning_tokens.
  const stageB = await runDeepSeek({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), maxBudgetUsd: 0.55,
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_INPUT_PRICE_PER_MTOK: '0.28', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '0.42' },
    fetchImpl: scriptedFetch([
      deepseekReply({
        content: 'not json yet',
        usage: { prompt_tokens: 500_000, completion_tokens: 200_000, total_tokens: 700_000, completion_tokens_details: { reasoning_tokens: 150_000 } },
      }),
      deepseekReply({
        content: JSON.stringify(VALID),
        usage: { prompt_tokens: 500_000, completion_tokens: 300_000, total_tokens: 800_000, completion_tokens_details: { reasoning_tokens: 250_000 } },
      }),
    ]),
  });
  assert.equal(stageB.ok, true, stageB.error);
  assert.equal(stageB.meta.output_tokens, 500_000);
  assert.equal(stageB.meta.thoughts_tokens, 400_000);
  assert.equal(stageB.meta.over_budget, false);
  assert.equal(Math.round(stageB.meta.cost_usd_nominal * 1000) / 1000, 0.49);
});

test('DeepSeek: the turn budget, a timeout and unknown tools are execution failures, not silent successes', async () => {
  const loop = Array.from({ length: 2 }, () => deepseekReply({
    toolCalls: [{ id: 'c', type: 'function', function: { name: 'Glob', arguments: '{"pattern":"**/*.js"}' } }],
  }));
  const turns = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: scriptedFetch(loop), maxTurns: 2 });
  assert.equal(turns.errorKind, 'execution', 'a tool call in the tool-disabled final request is not a valid review');
  assert.equal(turns.meta.num_turns, 2);

  const timedOut = await runDeepSeek({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env,
    fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); },
  });
  assert.equal(timedOut.errorKind, 'timeout');

  const gw = gateway();
  const fetchImpl = scriptedFetch([
    deepseekReply({ toolCalls: [{ id: 'c', type: 'function', function: { name: 'Bash', arguments: '{"command":"rm -rf /"}' } }] }),
    deepseekReply({ content: JSON.stringify(VALID) }),
  ]);
  const unknown = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gw, env, fetchImpl });
  assert.equal(unknown.ok, true);
  assert.equal(gw.calls.length, 0, 'an undeclared tool never reaches the gateway');
  assert.match(fetchImpl.calls[1].body.messages.at(-1).content, /not available/);
});

test('DeepSeek: invalid tool arguments are reported back to the model instead of crashing', async () => {
  const gw = gateway();
  const fetchImpl = scriptedFetch([
    deepseekReply({ toolCalls: [{ id: 'c', type: 'function', function: { name: 'Read', arguments: '{"file_path":' } }] }),
    deepseekReply({ content: JSON.stringify(VALID) }),
  ]);
  const outcome = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gw, env, fetchImpl });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(gw.calls.length, 0);
  assert.match(fetchImpl.calls[1].body.messages.at(-1).content, /not valid JSON/);
});

// ---------------------------------------------------------------- Gemini

const geminiReply = ({ parts, usage = {}, finish = 'STOP', model = 'gemini-flash-latest' }) => response({
  modelVersion: model,
  candidates: [{ finishReason: finish, content: { parts } }],
  usageMetadata: usage,
});

const geminiEnv = { GEMINI_API_KEY: 'g-key' };

test('Gemini: functionCall turns are executed through the gateway and the model parts (with signatures) are preserved', async () => {
  const gw = gateway();
  const fetchImpl = scriptedFetch([
    geminiReply({
      parts: [{ text: 'Let me search.' }, { thoughtSignature: 'sig-1' }, { functionCall: { name: 'Grep', args: { pattern: 'retry' } } }],
      usage: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 30, totalTokenCount: 140 },
    }),
    geminiReply({ parts: [{ text: JSON.stringify(VALID) }], usage: { promptTokenCount: 150, candidatesTokenCount: 40, totalTokenCount: 190 } }),
  ]);
  const outcome = await runGemini({ prompt: 'review this', schema: RESULT_SCHEMA, toolGateway: gw, env: geminiEnv, fetchImpl });

  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(outcome.structured, VALID);
  assert.deepEqual(gw.calls, [{ name: 'Grep', input: { pattern: 'retry' } }]);
  const first = fetchImpl.calls[0];
  assert.equal(first.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent');
  assert.equal(first.headers['x-goog-api-key'], 'g-key');
  assert.equal(first.body.tools[0].functionDeclarations.length, 3);
  const readDecl = first.body.tools[0].functionDeclarations.find((d) => d.name === 'Read');
  assert.equal(readDecl.parameters, undefined, 'parameters and parametersJsonSchema are mutually exclusive');
  assert.equal(readDecl.parametersJsonSchema.properties.file_path.minLength, undefined, 'unsupported JSON Schema keys are stripped');
  assert.equal(first.body.generationConfig.thinkingConfig.thinkingLevel, 'medium');
  assert.equal(first.body.contents[0].parts[0].text, 'review this');

  const contents = fetchImpl.calls[1].body.contents;
  assert.deepEqual(contents[1].parts.find((p) => p.thoughtSignature)?.thoughtSignature, 'sig-1', 'thought signatures go back verbatim');
  assert.equal(contents[2].role, 'user');
  assert.equal(contents[2].parts[0].functionResponse.name, 'Grep');
  assert.match(contents[2].parts[0].functionResponse.response.output, /content of retry/);

  assert.equal(outcome.meta.provider, 'gemini');
  assert.equal(outcome.meta.num_turns, 2);
  assert.equal(outcome.meta.exploration_stop_reason, 'voluntary');
  assert.equal(outcome.meta.tool_calls, 1);
  assert.equal(outcome.meta.input_tokens, 250);
  assert.equal(outcome.meta.output_tokens, 50);
  assert.equal(outcome.meta.thoughts_tokens, 30);
});

test('Gemini: a non-JSON answer is followed by one schema-constrained request without tools', async () => {
  const fetchImpl = scriptedFetch([
    geminiReply({ parts: [{ text: 'Nothing suspicious.' }] }),
    geminiReply({ parts: [{ text: JSON.stringify(VALID) }] }),
  ]);
  const outcome = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.meta.used_response_json_schema, true);
  const final = fetchImpl.calls[1].body;
  assert.equal(final.tools, undefined);
  assert.equal(final.generationConfig.responseMimeType, 'application/json');
  assert.equal(final.generationConfig.responseSchema, undefined, 'use responseJsonSchema rather than OpenAPI responseSchema');
  assert.equal(final.generationConfig.responseJsonSchema.additionalProperties, false);
  assert.equal(final.generationConfig.responseJsonSchema.properties.findings.maxItems, undefined, 'array length bounds are stripped for Gemini serving state limit');
  assert.equal(final.generationConfig.responseJsonSchema.properties.coverage.properties.reviewedPaths.maxItems, undefined);
  assert.equal(final.generationConfig.responseJsonSchema.required.includes('coverage'), true);
  assert.equal(final.generationConfig.responseJsonSchema.properties.coverage.properties.complete.type, 'boolean');
});

test('Gemini: schema-invalid, empty and truncated structured results are malformed failures', async () => {
  for (const reply of [
    geminiReply({ parts: [{ text: '{"summary":"only this"}' }] }),
    geminiReply({ parts: [{ text: '' }] }),
    geminiReply({ parts: [{ text: '{"summary":"x"}' }], finish: 'MAX_TOKENS' }),
  ]) {
    const fetchImpl = scriptedFetch([reply, reply]);
    const outcome = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorKind, 'malformed');
  }
});

test('Gemini: HTTP errors are classified, and the API key is never sent to a non-Google host', async () => {
  for (const [status, kind] of [[403, 'config'], [404, 'config'], [429, 'unavailable'], [500, 'unavailable']]) {
    const fetchImpl = scriptedFetch([response('no', status)]);
    const outcome = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl });
    assert.equal(outcome.errorKind, kind, `HTTP ${status}`);
    assert.equal(fetchImpl.calls.length, 1);
  }
  const missing = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: {}, fetchImpl: scriptedFetch([]) });
  assert.equal(missing.errorKind, 'config');
  assert.equal(geminiBaseUrl({}), 'https://generativelanguage.googleapis.com');
  assert.throws(() => geminiBaseUrl({ GEMINI_API_BASE_URL: 'https://evil.example' }), /must be/);
  assert.equal(geminiBaseUrl({ GEMINI_API_BASE_URL: 'http://127.0.0.1:8080' }), 'http://127.0.0.1:8080');
});

test('Gemini: usage and configured prices are reported as a nominal estimate', async () => {
  const fetchImpl = scriptedFetch([geminiReply({
    parts: [{ text: JSON.stringify(VALID) }],
    usage: { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000, thoughtsTokenCount: 400_000, totalTokenCount: 1_500_000 },
  })]);
  const outcome = await runGemini({
    prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), fetchImpl,
    env: { GEMINI_API_KEY: 'k', GEMINI_INPUT_PRICE_PER_MTOK: '0.30', GEMINI_OUTPUT_PRICE_PER_MTOK: '2.50' },
  });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.meta.cost_source, 'configured-prices');
  // 1.0M input * 0.30 + (0.1M output + 0.4M thoughts) * 2.50 = 0.30 + 1.25
  assert.equal(Math.round(outcome.meta.cost_usd_nominal * 1000) / 1000, 1.55);
});


test('both providers reserve the final turn when exploration keeps requesting tools, retaining honest partial coverage', async () => {
  const partial = {
    ...VALID,
    coverage: { complete: false, reviewedPaths: ['src/a.js'], unreviewedPaths: ['src/b.js'], note: 'Tool exploration limit reached.' },
  };
  const dsGateway = gateway();
  const dsFetch = scriptedFetch([
    ...[1, 2].map((i) => deepseekReply({
      reasoning: `read ${i}`,
      // A tool-calling response is not a final answer, even if it happens to contain schema-valid JSON.
      content: JSON.stringify(VALID),
      toolCalls: [{ id: `call_${i}`, type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }],
    })),
    deepseekReply({ content: JSON.stringify(partial) }),
  ]);
  const ds = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: dsGateway, env, fetchImpl: dsFetch, maxTurns: 4 });
  assert.equal(ds.ok, true, ds.error);
  assert.deepEqual(ds.structured, partial);
  assert.equal(ds.meta.num_turns, 3);
  assert.equal(ds.meta.exploration_stop_reason, 'turn_limit');
  assert.equal(dsGateway.calls.length, 2);
  assert.equal(dsFetch.calls.length, 3);
  const dsFinal = dsFetch.calls.at(-1).body;
  assert.equal(dsFinal.tool_choice, 'none');
  assert.deepEqual(dsFinal.response_format, { type: 'json_object' });
  assert.deepEqual(dsFinal.messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content), ['read 1', 'read 2']);
  assert.deepEqual(dsFinal.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['call_1', 'call_2']);
  assert.match(dsFinal.messages.at(-1).content, /not_examined/);
  assert.doesNotMatch(dsFinal.messages.at(-1).content, /unreviewedPaths|reviewedPaths/);

  const gmGateway = gateway();
  const gmFetch = scriptedFetch([
    ...[1, 2].map((i) => geminiReply({ parts: [
      { text: JSON.stringify(VALID) },
      { functionCall: { name: 'Read', args: { file_path: 'src/a.js' }, id: `call_${i}` }, thoughtSignature: `sig-${i}` },
    ] })),
    geminiReply({ parts: [{ text: JSON.stringify(partial) }] }),
  ]);
  const gm = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gmGateway, env: geminiEnv, fetchImpl: gmFetch, maxTurns: 4 });
  assert.equal(gm.ok, true, gm.error);
  assert.deepEqual(gm.structured, partial);
  assert.equal(gm.meta.num_turns, 3);
  assert.equal(gm.meta.exploration_stop_reason, 'turn_limit');
  assert.equal(gm.meta.used_response_json_schema, true);
  assert.equal(gmGateway.calls.length, 2);
  assert.equal(gmFetch.calls.length, 3);
  const gmFinal = gmFetch.calls.at(-1).body;
  assert.equal(gmFinal.tools, undefined);
  assert.ok(gmFinal.generationConfig.responseJsonSchema);
  assert.deepEqual(gmFinal.contents.filter((c) => c.role === 'model').map((c) => c.parts.find((p) => p.functionCall).thoughtSignature), ['sig-1', 'sig-2']);
  assert.deepEqual(gmFinal.contents.flatMap((c) => c.parts.filter((p) => p.functionResponse).map((p) => p.functionResponse.id)), ['call_1', 'call_2']);
  assert.match(gmFinal.contents.at(-1).parts.at(-1).text, /not_examined/);
  assert.doesNotMatch(gmFinal.contents.at(-1).parts.at(-1).text, /unreviewedPaths|reviewedPaths/);
});

test('wall-clock reservation leaves finalization time and preserves prior completed tool exchanges', async () => {
  assert.equal(explorationDeadline(0, 480_000), 320_000);
  assert.equal(explorationDeadline(0, 900_000), 720_000);
  const partial = { ...VALID, coverage: { complete: false, reviewedPaths: ['src/a.js'], unreviewedPaths: ['src/b.js'], note: 'Time limit.' } };
  for (const [run, e, read, reply] of [
    [runDeepSeek, env, deepseekReply({ toolCalls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] }), deepseekReply({ content: JSON.stringify(partial) })],
    [runGemini, geminiEnv, geminiReply({ parts: [{ functionCall: { name: 'Read', args: { file_path: 'src/a.js' }, id: 'c1' }, thoughtSignature: 's1' }] }), geminiReply({ parts: [{ text: JSON.stringify(partial) }] })],
  ]) {
    const gw = gateway();
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1) return read;
      if (bodies.length === 2) return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('stage timeout did not fire')), 2000);
        const stop = () => { clearTimeout(timer); reject(init.signal.reason); };
        if (init.signal.aborted) stop();
        else init.signal.addEventListener('abort', stop, { once: true });
      });
      assert.equal(bodies.length, 3);
      return reply;
    };
    const outcome = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gw, env: e, fetchImpl, timeoutMs: 1000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.deepEqual(outcome.structured, partial);
    assert.equal(outcome.meta.exploration_stop_reason, 'wall_time');
    assert.deepEqual(outcome.meta.timing.turns.map(x => x.phase), ['explore', 'explore', 'final']);
    assert.equal(outcome.meta.timing.turns[1].outcome, 'timeout_before_headers');
    assert.equal(gw.calls.length, 1);
    const final = bodies[2];
    if (run === runDeepSeek) {
      assert.equal(final.tool_choice, 'none');
      assert.ok(final.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c1'));
    } else {
      assert.equal(final.tools, undefined);
      assert.ok(final.contents.some(c => c.parts.some(p => p.functionResponse?.id === 'c1')));
    }
  }
});

test('a one-turn budget is final-output-only for both providers', async () => {
  const dsFetch = scriptedFetch([deepseekReply({ content: JSON.stringify(VALID) })]);
  const ds = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: dsFetch, maxTurns: 1 });
  assert.equal(ds.ok, true, ds.error);
  assert.equal(ds.meta.num_turns, 1);
  assert.equal(dsFetch.calls[0].body.tool_choice, 'none');
  const gmFetch = scriptedFetch([geminiReply({ parts: [{ text: JSON.stringify(VALID) }] })]);
  const gm = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl: gmFetch, maxTurns: 1 });
  assert.equal(gm.ok, true, gm.error);
  assert.equal(gm.meta.num_turns, 1);
  assert.equal(gmFetch.calls[0].body.tools, undefined);
  assert.ok(gmFetch.calls[0].body.generationConfig.responseJsonSchema);
});


const findingText = 'When CACHE_MISS is true, the handler skips persisting the record, so RECORD_LOST occurs.';
const OVERLONG = {
  ...VALID,
  findings: [{ severity: 'P2', title: 'Missing persistence', path: 'src/a.js', failure_path: (findingText + ' ').repeat(10) }],
};
const SHORTENED = { ...OVERLONG, findings: [{ ...OVERLONG.findings[0], failure_path: findingText }] };
const REPLACEMENT = { f0: findingText };

test('field-only repair merges exactly the overlong fields and leaves protected data untouched', () => {
  const original = { ...OVERLONG, prior_findings: [{ id: 'F001', verification: 'STILL_OPEN', evidence: 'Still reproducible.' }] };
  const repaired = { ...SHORTENED, prior_findings: original.prior_findings };
  const before = structuredClone(original);
  const plan = lengthRepairPlan(original, RESULT_SCHEMA);
  assert.ok(plan);
  assert.match(plan.instruction, /\$\.findings\[0\]\.failure_path: maximum 600 characters/);
  assert.deepEqual(plan.repairSchema.required, ['f0']);
  assert.deepEqual(plan.merge(REPLACEMENT), repaired);
  assert.deepEqual(original, before, 'original is not mutated');
  for (const changed of [
    {}, repaired, { f0: findingText, findings: [] }, { f0: findingText, severity: 'P3' },
    { f0: '  ' }, { f0: 1 }, { f0: OVERLONG.findings[0].failure_path },
    { f0: findingText, coverage: { complete: false } }, { f0: findingText, prior_findings: [] },
    JSON.parse('{"f0":"valid replacement","__proto__":{}}'),
  ]) assert.equal(plan.merge(changed), null);
  assert.equal(lengthRepairPlan({ ...original, findings: [{ ...original.findings[0], severity: 'P9' }] }, RESULT_SCHEMA), null);
  assert.equal(lengthRepairPlan({ ...original, extra: 1 }, RESULT_SCHEMA), null);
  assert.equal(lengthRepairPlan(JSON.parse(JSON.stringify(original).replace(/}$/, ',"__proto__":{}}')), RESULT_SCHEMA), null);
});

test('#270: known descriptive alias is folded losslessly, or repaired once with all protected fields intact', async () => {
  const note = 'The write happens after the early return.';
  const withNote = (value) => ({ ...value, findings: [{ ...value.findings[0], failure_path_note: note }] });
  const merged = { ...SHORTENED, findings: [{ ...SHORTENED.findings[0], failure_path: findingText + '\n' + note }] };
  for (const [run, e, reply] of [
    [runDeepSeek, env, (v) => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, (v) => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    const directFetch = scriptedFetch([reply(withNote(SHORTENED))]);
    const direct = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: directFetch, maxTurns: 1 });
    assert.equal(direct.ok, true, direct.error);
    assert.deepEqual(direct.structured, merged);
    assert.equal(direct.meta.format_normalization, true);
    assert.equal(directFetch.calls.length, 1);
    const f = scriptedFetch([reply(withNote(OVERLONG)), reply({ f0: findingText + '\n' + note })]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, merged);
    assert.equal(r.meta.format_repair, true);
    assert.equal(r.meta.format_normalization, false);
    assert.equal(f.calls.length, 2);
    const instruction = run === runDeepSeek ? f.calls[1].body.messages.at(-1).content : f.calls[1].body.contents.at(-1).parts.at(-1).text;
    assert.ok(instruction.includes(note), 'repair receives the folded material evidence');
    assert.equal(run === runDeepSeek ? f.calls[1].body.reasoning_effort : f.calls[1].body.generationConfig.thinkingConfig.thinkingLevel, 'low');
    for (const bad of [
      { ...withNote(OVERLONG), extra: true },
      { ...withNote(OVERLONG), findings: [{ ...withNote(OVERLONG).findings[0], failure_path_note: 42 }] },
      { ...withNote(OVERLONG), findings: [{ ...withNote(OVERLONG).findings[0], severity: 'P9' }] },
    ]) {
      const invalid = scriptedFetch([reply(bad)]);
      const result = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: invalid });
      assert.equal(result.errorKind, 'malformed');
      assert.equal(invalid.calls.length, 1);
    }
    const drop = scriptedFetch([reply(withNote(OVERLONG)), reply(VALID)]);
    assert.equal((await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: drop })).ok, false);
    assert.equal(drop.calls.length, 2);
  }
});

test('both providers reserve and charge a single format repair after tool exploration and final output', async () => {
  const dsFetch = scriptedFetch([
    ...[1, 2].map((i) => deepseekReply({ reasoning: 'read', toolCalls: [{ id: `c${i}`, type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] })),
    deepseekReply({ content: JSON.stringify(OVERLONG), reasoning: 'reviewed', usage: { prompt_tokens: 1000, completion_tokens: 200 } }),
    deepseekReply({ content: JSON.stringify(REPLACEMENT), usage: { prompt_tokens: 500, completion_tokens: 100 } }),
  ]);
  const dsGateway = gateway();
  const ds = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: dsGateway, env, fetchImpl: dsFetch, maxTurns: 4 });
  assert.equal(ds.ok, true, ds.error);
  assert.deepEqual(ds.structured, SHORTENED);
  assert.equal(ds.meta.format_repair, true);
  assert.equal(ds.meta.num_turns, 4);
  assert.equal(ds.meta.input_tokens, 1500);
  assert.equal(ds.meta.output_tokens, 300);
  assert.equal(dsGateway.calls.length, 2);
  assert.equal(dsFetch.calls.at(-1).body.tool_choice, 'none');
  assert.match(dsFetch.calls.at(-1).body.messages.at(-1).content, /FORMAT REPAIR ONLY/);
  assert.equal(dsFetch.calls.at(-1).body.messages.at(-2).content, JSON.stringify(OVERLONG));
  assert.match(dsFetch.calls[0].body.messages[0].content, /findings\[\]\.failure_path <= 600 characters/);

  const gmFetch = scriptedFetch([
    ...[1, 2].map((i) => geminiReply({ parts: [{ functionCall: { name: 'Read', args: { file_path: 'src/a.js' }, id: `c${i}` }, thoughtSignature: `sig${i}` }] })),
    geminiReply({ parts: [{ text: JSON.stringify(OVERLONG) }], usage: { promptTokenCount: 1000, candidatesTokenCount: 200 } }),
    geminiReply({ parts: [{ text: JSON.stringify(REPLACEMENT) }], usage: { promptTokenCount: 500, candidatesTokenCount: 100 } }),
  ]);
  const gmGateway = gateway();
  const gm = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gmGateway, env: geminiEnv, fetchImpl: gmFetch, maxTurns: 4 });
  assert.equal(gm.ok, true, gm.error);
  assert.deepEqual(gm.structured, SHORTENED);
  assert.equal(gm.meta.format_repair, true);
  assert.equal(gm.meta.num_turns, 4);
  assert.equal(gm.meta.input_tokens, 1500);
  assert.equal(gm.meta.output_tokens, 300);
  assert.equal(gmGateway.calls.length, 2);
  assert.equal(gmFetch.calls.at(-1).body.tools, undefined);
  assert.deepEqual(gmFetch.calls.at(-1).body.generationConfig.responseJsonSchema.required, ['f0']);
  assert.deepEqual(Object.keys(gmFetch.calls.at(-1).body.generationConfig.responseJsonSchema.properties), ['f0']);
  assert.match(gmFetch.calls.at(-1).body.contents.at(-1).parts.at(-1).text, /FORMAT REPAIR ONLY/);
  assert.equal(gmFetch.calls.at(-1).body.contents.at(-2).parts[0].text, JSON.stringify(OVERLONG));
  assert.match(gmFetch.calls[0].body.contents[0].parts[1].text, /findings\[\]\.failure_path <= 600 characters/);
});

test('format repair rejects dropped findings, cannot retry again, and respects remaining turn and cost budgets', async () => {
  for (const [run, e, reply] of [
    [runDeepSeek, env, (v) => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, (v) => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    for (const bad of [{ ...SHORTENED, findings: [] }, { f0: OVERLONG.findings[0].failure_path }, {}, { ...REPLACEMENT, severity: 'P3' }]) {
      const f = scriptedFetch([reply(OVERLONG), reply(bad), reply(SHORTENED)]);
      const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 14 });
      assert.equal(r.ok, false);
      assert.equal(r.errorKind, 'malformed');
      assert.equal(f.calls.length, 2, 'never a second repair');
    }
    const f = scriptedFetch([reply(OVERLONG)]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 1 });
    assert.equal(r.ok, false);
    assert.equal(f.calls.length, 1);
    const invalid = scriptedFetch([reply({ ...OVERLONG, coverage: {} }), reply(SHORTENED)]);
    const bad = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: invalid, maxTurns: 14 });
    assert.equal(bad.ok, false);
    assert.equal(invalid.calls.length, 1, 'structural errors cannot be repaired by changing conclusions');
  }
  for (const [run, e, replies] of [
    [runDeepSeek, { ...env, DEEPSEEK_INPUT_PRICE_PER_MTOK: '1', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '2' }, [
      deepseekReply({ content: JSON.stringify(OVERLONG), usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } }),
      deepseekReply({ content: JSON.stringify(REPLACEMENT), usage: { prompt_tokens: 300_000, completion_tokens: 100_000 } }),
    ]],
    [runGemini, { ...geminiEnv, GEMINI_INPUT_PRICE_PER_MTOK: '1', GEMINI_OUTPUT_PRICE_PER_MTOK: '2' }, [
      geminiReply({ parts: [{ text: JSON.stringify(OVERLONG) }], usage: { promptTokenCount: 100_000, candidatesTokenCount: 50_000 } }),
      geminiReply({ parts: [{ text: JSON.stringify(REPLACEMENT) }], usage: { promptTokenCount: 300_000, candidatesTokenCount: 100_000 } }),
    ]],
  ]) {
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: scriptedFetch(replies), maxTurns: 3, maxBudgetUsd: 0.5 });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, 'budget');
    assert.equal(r.meta.num_turns, 2);
  }
});


test('#280: failure_path and prior evidence are repaired together without rewriting any review claims', async () => {
  const evidence = 'The current guard clears the busy flag on the original error path; the new test exercises that branch.';
  const original = { ...OVERLONG, prior_findings: [{ id: 'F001', verification: 'FIXED', evidence: (evidence + ' ').repeat(6) }] };
  const expected = { ...SHORTENED, prior_findings: [{ ...original.prior_findings[0], evidence }] };
  for (const [run, e, reply] of [
    [runDeepSeek, env, (v) => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, (v) => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    const f = scriptedFetch([reply(original), reply({ f0: findingText, f1: evidence })]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 3 });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, expected);
    assert.equal(r.meta.format_repair, true);
    assert.equal(f.calls.length, 2);
    const incomplete = scriptedFetch([reply(original), reply(REPLACEMENT)]);
    const rejected = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: incomplete });
    assert.equal(rejected.errorKind, 'malformed');
    assert.equal(incomplete.calls.length, 2, 'missing field is rejected, not repaired again');
  }
});

test('#280: coverage_note folds losslessly; coverage claims and unrelated structural errors stay protected', async () => {
  const note = 'Reviewed the assigned files; extra context was inspected.';
  const withAlias = { ...VALID, coverage_note: note, coverage: { ...VALID.coverage, note: 'Original note.' } };
  const expected = { ...VALID, coverage: { ...VALID.coverage, note: 'Original note.\n' + note } };
  const missingNote = structuredClone(withAlias);
  delete missingNote.coverage.note;
  for (const [run, e, reply] of [
    [runDeepSeek, env, (v) => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, (v) => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    for (const [input, output] of [[withAlias, expected], [missingNote, { ...VALID, coverage: { ...VALID.coverage, note } }]]) {
      const f = scriptedFetch([reply(input)]);
      const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 1 });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(r.structured, output);
      assert.equal(r.meta.format_normalization, true);
      assert.equal(f.calls.length, 1);
    }
    const long = { ...withAlias, coverage_note: note.repeat(10) };
    const f = scriptedFetch([reply(long), reply({ f0: 'Original note. ' + note })]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, { ...VALID, coverage: { ...VALID.coverage, note: 'Original note. ' + note } });
    assert.equal(f.calls.length, 2);
    for (const bad of [
      { ...withAlias, coverage_note: 7 }, { ...withAlias, coverage: {} },
      { ...withAlias, extra: true }, { ...withAlias, coverage: { ...VALID.coverage, note: 7 } },
      { ...withAlias, coverage: { ...VALID.coverage, complete: 'true' } },
    ]) {
      const invalid = scriptedFetch([reply(bad)]);
      const rejected = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: invalid });
      assert.equal(rejected.errorKind, 'malformed');
      assert.equal(invalid.calls.length, 1);
    }
  }
});

test('field-only repair preserves the entire revision impact object and rejects unrelated revision schema errors', () => {
  const impact = { reuse_safe: true, scope: 'local', evidence: 'Read the current modified function and its call site.', checked_paths: ['src/a.js'] };
  const original = { ...OVERLONG, revision_impact: impact };
  const plan = lengthRepairPlan(original, REVISION_RESULT_SCHEMA);
  assert.deepEqual(plan.merge(REPLACEMENT), { ...SHORTENED, revision_impact: impact });
  assert.equal(plan.merge({ ...REPLACEMENT, revision_impact: { ...impact, reuse_safe: false } }), null);
  assert.equal(lengthRepairPlan({ ...original, revision_impact: { ...impact, scope: 'unknown' } }, REVISION_RESULT_SCHEMA), null);
});


test('#234: a truncated final answer can recover once within budget, retaining analysis and disabling tools', async () => {
  const read = deepseekReply({ reasoning: 'read evidence', toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] });
  const truncated = deepseekReply({ finish: 'length', content: '{"summary":"unfinished', reasoning: 'finished analysis', usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  const recovered = deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 500, completion_tokens: 100 } });
  const f = scriptedFetch([read, truncated, recovered]);
  const gw = gateway();
  const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gw, env, fetchImpl: f, maxTurns: 3 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.meta.num_turns, 3);
  assert.equal(r.meta.truncation_recovery, true);
  assert.equal(r.meta.format_repair, false);
  assert.equal(r.meta.final_effort, 'low');
  assert.equal(r.meta.finish_reason, 'stop');
  assert.equal(r.meta.input_tokens, 1500);
  assert.equal(r.meta.output_tokens, 300);
  assert.equal(gw.calls.length, 1);
  assert.equal(f.calls[0].body.reasoning_effort, 'high');
  assert.ok(f.calls.slice(1).every(c => c.body.tool_choice === 'none' && c.body.reasoning_effort === 'low'));
  const final = f.calls.at(-1).body.messages;
  assert.equal(final.at(-2).reasoning_content, 'finished analysis');
  assert.equal(final.at(-2).content, '{"summary":"unfinished');
  assert.match(final.at(-1).content, /previous final JSON response was truncated/);
});

test('truncation recovery cannot retry twice, also repair the result, retry a repair, or exceed budget', async () => {
  const prose = deepseekReply({ content: 'analysis complete' });
  const cut = deepseekReply({ finish: 'length', reasoning: 'analysis' });
  for (const second of [cut, deepseekReply({ content: JSON.stringify(OVERLONG) })]) {
    const f = scriptedFetch([prose, cut, second, deepseekReply({ content: JSON.stringify(VALID) })]);
    const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: f, maxTurns: 14 });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, 'malformed');
    assert.equal(f.calls.length, 3, 'one recovery only');
    assert.equal(r.meta.truncation_recovery, true);
  }
  const noRoom = scriptedFetch([cut]);
  const a = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: noRoom, maxTurns: 1 });
  assert.equal(a.ok, false);
  assert.equal(noRoom.calls.length, 1);
  assert.equal(a.meta.finish_reason, 'length');
  const repair = scriptedFetch([deepseekReply({ content: JSON.stringify(OVERLONG) }), cut, deepseekReply({ content: JSON.stringify(VALID) })]);
  const b = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: repair, maxTurns: 14 });
  assert.equal(b.ok, false);
  assert.equal(b.meta.format_repair, true);
  assert.equal(b.meta.truncation_recovery, false);
  assert.equal(repair.calls.length, 2);
  const budget = scriptedFetch([prose, deepseekReply({ finish: 'length', usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } }), deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 300_000, completion_tokens: 100_000 } })]);
  const c = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: { ...env, DEEPSEEK_INPUT_PRICE_PER_MTOK: '1', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '2' }, fetchImpl: budget, maxTurns: 3, maxBudgetUsd: 0.5 });
  assert.equal(c.ok, false);
  assert.equal(c.errorKind, 'budget');
  assert.equal(c.meta.num_turns, 3);
});


test('a no-tool exploration answer truncated by length uses the same single recovery allowance', async () => {
  // Even a parseable prefix marked length is incomplete and must not be accepted as the review.
  const cut = deepseekReply({ finish: 'length', content: JSON.stringify(VALID), reasoning: 'partial answer', usage: { prompt_tokens: 100, completion_tokens: 50 } });
  const recovered = deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 200, completion_tokens: 100 } });
  const f = scriptedFetch([cut, recovered]);
  const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: f, maxTurns: 2 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.meta.num_turns, 2);
  assert.equal(r.meta.truncation_recovery, true);
  assert.equal(r.meta.format_repair, false);
  assert.equal(r.meta.final_effort, 'low');
  assert.equal(r.meta.input_tokens, 300);
  assert.equal(r.meta.output_tokens, 150);
  assert.equal(f.calls[1].body.tool_choice, 'none');
  assert.equal(f.calls[1].body.reasoning_effort, 'low');
  assert.equal(f.calls[1].body.messages.at(-2).reasoning_content, 'partial answer');
  assert.match(f.calls[1].body.messages.at(-1).content, /previous final JSON response was truncated/);

  for (const next of [cut, deepseekReply({ content: JSON.stringify(OVERLONG) })]) {
    const again = scriptedFetch([cut, next, recovered]);
    const failed = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: again, maxTurns: 14 });
    assert.equal(failed.ok, false);
    assert.equal(failed.errorKind, 'malformed');
    assert.equal(again.calls.length, 2, 'no second recovery or extra format repair even with spare turns');
    assert.equal(failed.meta.truncation_recovery, true);
    assert.equal(failed.meta.format_repair, false);
  }
});

test('experimental exploration JSON mode keeps thinking and tools, accepts a valid direct answer without an extra final request', async () => {
  for (const enabled of [false, true]) {
    const f = scriptedFetch([
      deepseekReply({ reasoning: 'Read evidence.', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] }),
      deepseekReply({ content: JSON.stringify(VALID) }),
    ]);
    const gw = gateway();
    const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gw, env, fetchImpl: f, explorationJsonMode: enabled });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, VALID);
    assert.equal(f.calls.length, 2);
    assert.equal(gw.calls.length, 1);
    for (const { body } of f.calls) {
      assert.deepEqual(body.response_format, enabled ? { type: 'json_object' } : undefined);
      assert.equal(body.thinking.type, 'enabled');
      assert.ok(body.tools.length > 0);
      assert.equal(body.tool_choice, undefined);
    }
  }
});

test('direct valid exploration answers report their actual reasoning effort without another request', async () => {
  for (const effort of ['high', 'max', 'none']) {
    const f = scriptedFetch([deepseekReply({ content: JSON.stringify(VALID) })]);
    const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: f, effort });
    assert.equal(r.ok, true, r.error);
    assert.equal(f.calls.length, 1);
    assert.equal(r.meta.final_effort, effort);
    assert.equal(r.meta.truncation_recovery, false);
  }
});


test('minimal review result omits nonessential text and absent prior verdicts without repair', async () => {
  const minimal = { findings: [], coverage: { complete: true, reviewedPaths: ['src/a.js'], unreviewedPaths: [] } };
  for (const [run, e, reply] of [
    [runDeepSeek, env, v => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, v => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    const f = scriptedFetch([reply(minimal)]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 1 });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, minimal);
    assert.equal(f.calls.length, 1);
  }
  assert.equal(validateResult({ ...minimal, prior_findings: null }, RESULT_SCHEMA).ok, false);
  assert.equal(validateResult({ ...minimal, findings: undefined }, RESULT_SCHEMA).ok, false);
  assert.equal(validateResult({ findings: [] }, RESULT_SCHEMA).ok, false);
});

test('#152: missing-only core fields get one tool-disabled re-delivery, retaining supplied claims', async () => {
  const finding = { severity: 'P2', title: 'Missing persistence', path: 'src/a.js', failure_path: findingText };
  const coverage = { complete: false, reviewedPaths: ['src/a.js'], unreviewedPaths: ['src/b.js'] };
  const examples = [
    [{ summary: 'Original summary only' }, { findings: [finding], coverage }, { summary: 'Original summary only', findings: [finding], coverage }],
    [{ findings: [finding], coverage: { reviewedPaths: ['src/a.js'] } }, { coverage: { complete: false, unreviewedPaths: ['src/b.js'] } }, { findings: [finding], coverage }],
  ];
  for (const [run, e, reply] of [
    [runDeepSeek, env, v => deepseekReply({ content: JSON.stringify(v) })],
    [runGemini, geminiEnv, v => geminiReply({ parts: [{ text: JSON.stringify(v) }] })],
  ]) {
    for (const [original, patch, expected] of examples) {
      const f = scriptedFetch([reply(original), reply(patch)]);
      const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 3 });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(r.structured, expected);
      assert.equal(r.meta.format_repair, true);
      assert.equal(f.calls.length, 2);
      if (run === runDeepSeek) {
        assert.equal(f.calls[1].body.tool_choice, 'none');
        assert.match(f.calls[1].body.messages.at(-1).content, /omitted required fields/);
      } else {
        assert.equal(f.calls[1].body.tools, undefined);
        assert.deepEqual(f.calls[1].body.generationConfig.responseJsonSchema.required, Object.keys(patch));
      }
    }
    const partial = examples[1][0];
    for (const bad of [
      { ...examples[1][1], findings: [] },
      { coverage: { ...coverage, reviewedPaths: ['src/b.js'] } },
      { coverage: { complete: true } }, {},
    ]) {
      const f = scriptedFetch([reply(partial), reply(bad)]);
      const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f });
      assert.equal(r.errorKind, 'malformed');
      assert.equal(f.calls.length, 2, 'only one repair; supplied findings and coverage cannot be replaced');
    }
    for (const bad of [
      { summary: 'x', findings: null }, { summary: 'x', extra: true },
      { findings: [finding], coverage: { complete: 'yes' } },
    ]) {
      const f = scriptedFetch([reply(bad)]);
      const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f });
      assert.equal(r.errorKind, 'malformed');
      assert.equal(f.calls.length, 1, 'not missing-only; existing invalid claims remain fail closed');
    }
    const f = scriptedFetch([reply({ summary: 'x' })]);
    const r = await run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl: f, maxTurns: 1 });
    assert.equal(r.errorKind, 'malformed');
    assert.equal(f.calls.length, 1, 'no remaining turn, never fabricate core fields');
  }
});

test('missing revision proof is not inferred or repaired as ordinary missing core fields', async () => {
  const f = scriptedFetch([deepseekReply({ content: JSON.stringify(VALID) })]);
  const r = await runDeepSeek({ prompt: 'p', schema: REVISION_RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: f });
  assert.equal(r.errorKind, 'malformed');
  assert.equal(f.calls.length, 1);
});

// ---------------------------------------------------------------- shared validation

test('the shared validator enforces the review schema the Claude SDK would have enforced', () => {
  assert.equal(validateResult(VALID, RESULT_SCHEMA).ok, true);
  assert.equal(validateResult({ ...VALID, extra: 1 }, RESULT_SCHEMA).ok, false, 'additionalProperties:false');
  assert.equal(validateResult({ ...VALID, findings: [{ severity: 'P9', title: 't', path: 'a', failure_path: '' }] }, RESULT_SCHEMA).ok, false, 'enum');
  assert.equal(validateResult({ ...VALID, coverage: { ...VALID.coverage, complete: 'yes' } }, RESULT_SCHEMA).ok, false, 'boolean');
  assert.equal(validateResult({ summary: '', findings: [], prior_findings: [], coverage: VALID.coverage }, RESULT_SCHEMA).ok, false, 'minLength');
});

test('schema instructions are generated from the real schema', () => {
  assert.match(schemaInstruction(RESULT_SCHEMA), /JSON only|Return ONLY one JSON object/);
  assert.match(schemaInstruction(RESULT_SCHEMA), /"prior_findings"/);
  assert.match(schemaInstruction(RESULT_SCHEMA), /Each finding has only these keys: severity, title, path, failure_path/);
  assert.match(schemaInstruction(RESULT_SCHEMA), /Aim for at most 450 characters/);
  const lines = schemaInstruction(LITE_RESULT_SCHEMA).split('\n');
  const i = lines.findIndex(line => line.startsWith('Illustrative JSON shape only'));
  assert.ok(i >= 0);
  assert.equal(validateResult(JSON.parse(lines[i + 1]), LITE_RESULT_SCHEMA).ok, true);
  const gemini = toGeminiJsonSchema(RESULT_SCHEMA);
  assert.equal(gemini.properties.summary.minLength, undefined);
  assert.equal(gemini.properties.findings.maxItems, undefined);
  assert.equal(gemini.properties.coverage.properties.reviewedPaths.maxItems, undefined);
  assert.equal(gemini.properties.coverage.properties.reviewedPaths.items.type, 'string');
});

test('DeepSeek and Gemini receive real Read/Glob/Grep tool declarations from a ReadOnlyToolGateway instance', async () => {
  const realGateway = new ReadOnlyToolGateway({ safeRoot: process.cwd(), contextRoot: null, maxCalls: 4 });

  const deepseekSeen = [];
  const deepseekFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    deepseekSeen.push(body);
    return { ok: true, status: 200, async json() { return { model: 'deepseek-flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(VALID) } }] }; } };
  };
  const dsOutcome = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: realGateway, fetchImpl: deepseekFetch, env: { DEEPSEEK_API_KEY: 'k' } });
  assert.equal(dsOutcome.ok, true, dsOutcome.error);
  assert.deepEqual(deepseekSeen[0].tools.map((t) => t.function.name), ['Read', 'Glob', 'Grep']);

  const geminiSeen = [];
  const geminiFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    geminiSeen.push(body);
    return { ok: true, status: 200, async json() { return { modelVersion: 'gemini-flash-latest', candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify(VALID) }] } }] }; } };
  };
  const gmOutcome = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: realGateway, fetchImpl: geminiFetch, env: { GEMINI_API_KEY: 'k' } });
  assert.equal(gmOutcome.ok, true, gmOutcome.error);
  assert.deepEqual(geminiSeen[0].tools[0].functionDeclarations.map((d) => d.name), ['Read', 'Glob', 'Grep']);
});

test('Gemini turn ending in MAX_TOKENS or SAFETY with no function calls fails immediately without falling through', async () => {
  for (const [finishReason, expectedKind] of [['MAX_TOKENS', 'malformed'], ['SAFETY', 'execution']]) {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            modelVersion: 'gemini-flash-latest',
            candidates: [{ finishReason, content: { role: 'model', parts: [{ text: 'partial' }] } }],
          };
        },
      };
    };
    const outcome = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), fetchImpl, env: { GEMINI_API_KEY: 'k' } });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorKind, expectedKind);
    assert.equal(calls, 1);
    assert.match(outcome.error, new RegExp(finishReason));
    if (finishReason === 'MAX_TOKENS') assert.equal(outcome.meta.exploration_stop_reason, 'truncated');
  }
});

test('Gemini and DeepSeek enforce maxBudgetUsd across both tool loop and structured output stages', async () => {
  const dsStageB = await runDeepSeek({
    prompt: 'p',
    schema: RESULT_SCHEMA,
    toolGateway: gateway(),
    maxBudgetUsd: 0.5,
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_INPUT_PRICE_PER_MTOK: '1.0', DEEPSEEK_OUTPUT_PRICE_PER_MTOK: '2.0' },
    fetchImpl: scriptedFetch([
      deepseekReply({ content: 'not json yet', usage: { prompt_tokens: 100_000, completion_tokens: 50_000, total_tokens: 150_000 } }),
      deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 400_000, completion_tokens: 100_000, total_tokens: 500_000 } }),
    ]),
  });
  assert.equal(dsStageB.ok, false);
  assert.equal(dsStageB.errorKind, 'budget');
  assert.equal(dsStageB.meta.over_budget, true);

  const gmStageA = await runGemini({
    prompt: 'p',
    schema: RESULT_SCHEMA,
    toolGateway: gateway(),
    maxBudgetUsd: 0.5,
    env: { GEMINI_API_KEY: 'k', GEMINI_INPUT_PRICE_PER_MTOK: '1.0', GEMINI_OUTPUT_PRICE_PER_MTOK: '2.0' },
    fetchImpl: scriptedFetch([
      geminiReply({ parts: [{ functionCall: { name: 'Read', args: { file_path: 'src/a.js' } } }], usage: { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000 } }),
    ]),
  });
  assert.equal(gmStageA.ok, false);
  assert.equal(gmStageA.errorKind, 'budget');
  assert.equal(gmStageA.meta.over_budget, true);

  const gmStageB = await runGemini({
    prompt: 'p',
    schema: RESULT_SCHEMA,
    toolGateway: gateway(),
    maxBudgetUsd: 0.5,
    env: { GEMINI_API_KEY: 'k', GEMINI_INPUT_PRICE_PER_MTOK: '1.0', GEMINI_OUTPUT_PRICE_PER_MTOK: '2.0' },
    fetchImpl: scriptedFetch([
      geminiReply({ parts: [{ text: 'not json yet' }], usage: { promptTokenCount: 100_000, candidatesTokenCount: 50_000 } }),
      geminiReply({ parts: [{ text: JSON.stringify(VALID) }], usage: { promptTokenCount: 400_000, candidatesTokenCount: 100_000 } }),
    ]),
  });
  assert.equal(gmStageB.ok, false);
  assert.equal(gmStageB.errorKind, 'budget');
  assert.equal(gmStageB.meta.over_budget, true);
});

test('timing diagnostics: per-turn API and tool time, phases and tokens, with no prompt or response text', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const slowGateway = { ...gateway(), async executeTool() { await sleep(15); return { ok: true, content: 'SECRET-SOURCE-TEXT' }; } };
  const fetchImpl = scriptedFetch([
    async () => { await sleep(20); return deepseekReply({
      reasoning: 'SECRET-THINKING', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 12 } },
    }); },
    deepseekReply({ content: 'not json yet' }),
    deepseekReply({ content: JSON.stringify(VALID), usage: { prompt_tokens: 50, completion_tokens: 5 } }),
  ]);
  const outcome = await runDeepSeek({ prompt: 'SECRET-PROMPT', schema: RESULT_SCHEMA, toolGateway: slowGateway, env, fetchImpl });
  assert.equal(outcome.ok, true, outcome.error);
  const t = outcome.meta.timing;
  assert.equal(t.requests, outcome.meta.num_turns);
  assert.deepEqual(t.turns.map((x) => x.phase), ['explore', 'explore', 'final'].slice(0, t.requests));
  assert.ok(t.turns[0].total_ms >= 15 && t.turns[0].headers_ms >= 15, 'request wall time is measured');
  assert.ok(t.turns[0].tool_ms >= 10 && t.turns[0].tool_calls === 1, 'tool time is attributed to the turn that asked for it');
  assert.ok(t.tool_ms >= 10 && t.api_ms >= t.turns[0].total_ms);
  assert.equal(t.turns[0].input_tokens, 100);
  assert.equal(t.turns[0].reasoning_tokens, 12);
  assert.ok(t.turns.every((x) => x.outcome === 'ok' && x.request_bytes > 0 && x.budget_left_ms > 0));
  assert.match(t.note, /unknown/);
  assert.doesNotMatch(JSON.stringify(t), /SECRET/, 'timing never carries prompts, source or model text');
});

test('timing diagnostics: timeout, HTTP and body failures are classified per turn, for both providers', async () => {
  const timeout = () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); };
  const a = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: timeout });
  assert.equal(a.errorKind, 'timeout');
  assert.equal(a.meta.timing.last_outcome, 'timeout_before_headers');
  assert.equal(a.meta.timing.turns[0].headers_ms, null, 'no headers arrived: unknown, not zero');

  const slowBody = { ok: true, status: 200, json: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); }, text: async () => '' };
  const b = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl: async () => slowBody });
  assert.equal(b.errorKind, 'timeout');
  assert.equal(b.meta.timing.last_outcome, 'timeout_reading_body');
  assert.ok(b.meta.timing.turns[0].headers_ms !== null && b.meta.timing.turns[0].body_ms !== null);

  const c = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: async () => response({ error: 'quota' }, 429) });
  assert.equal(c.meta.timing.last_outcome, 'http_429');
  assert.equal(c.meta.timing.turns[0].http_status, 429);

  const d = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: {} , fetchImpl: timeout });
  assert.equal(d.meta.timing, undefined, 'a config failure makes no request, so there is no timing');
});

// ---------------------------------------------------------------- cancellation

test('cancel signal reaches the DeepSeek and Gemini requests and ends the call as a failure', async () => {
  for (const [run, e, name] of [[runDeepSeek, env, 'DeepSeek'], [runGemini, geminiEnv, 'Gemini']]) {
    const controller = new AbortController();
    let seen = null;
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    const pending = run({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: e, fetchImpl, timeoutMs: 60_000, signal: controller.signal });
    await new Promise((r) => setImmediate(r));
    assert.equal(seen.aborted, false, name);
    controller.abort();
    const outcome = await pending;
    assert.equal(seen.aborted, true, name);
    assert.equal(outcome.ok, false, name);
  }
});

test('cancel signal aborts the Claude query', async () => {
  const { runClaude } = await import('../scripts/claude-provider.mjs');
  const controller = new AbortController();
  let abortSignal = null;
  const pending = runClaude({
    prompt: 'p', schema: RESULT_SCHEMA, maxTurns: 3, timeoutMs: 60_000, env: { CLAUDE_CODE_OAUTH_TOKEN: 't', PATH: '/usr/bin' }, signal: controller.signal,
    toolGateway: { getMcpToolNames: () => [], createMcpServer: () => ({}) },
    queryImpl: async function* ({ options }) {
      abortSignal = options.abortController.signal;
      await new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      yield null;
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(abortSignal.aborted, false);
  controller.abort();
  const outcome = await pending;
  assert.equal(abortSignal.aborted, true);
  assert.equal(outcome.ok, false);
});

test('revision evidence feedback uses existing exploration and final turns, not new requests', async () => {
  const valid = { ...VALID, revision_impact: { reuse_safe: true, scope: 'local', evidence: 'Relevant current-file lines establish the bounded impact.', checked_paths: ['src/a.js'] } };
  const tool = i => deepseekReply({ reasoning: 'read current context', toolCalls: [{ id: 'rev' + i, type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] });
  const dsFetch = scriptedFetch([tool(1), tool(2), deepseekReply({ content: JSON.stringify(valid) })]);
  const dsHints = [];
  const ds = await runDeepSeek({ prompt: 'p', schema: REVISION_RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: dsFetch, maxTurns: 4, revisionReadFeedback: available => { dsHints.push(available); return available ? 'REVISION CHECKPOINT' : 'REVISION FINAL'; } });
  assert.equal(ds.ok, true, ds.error);
  assert.deepEqual(dsHints, [true, false]);
  assert.equal(dsFetch.calls.length, 3);
  assert.match(dsFetch.calls[1].body.messages.at(-1).content, /REVISION CHECKPOINT/);
  assert.match(dsFetch.calls[2].body.messages.at(-1).content, /REVISION FINAL/);
  assert.equal(dsFetch.calls[2].body.tool_choice, 'none');
  const gmTool = i => geminiReply({ parts: [{ functionCall: { name: 'Read', args: { file_path: 'src/a.js' }, id: 'rev' + i }, thoughtSignature: 'rev-sig-' + i }] });
  const gmFetch = scriptedFetch([gmTool(1), gmTool(2), geminiReply({ parts: [{ text: JSON.stringify(valid) }] })]);
  const gmHints = [];
  const gm = await runGemini({ prompt: 'p', schema: REVISION_RESULT_SCHEMA, toolGateway: gateway(), env: geminiEnv, fetchImpl: gmFetch, maxTurns: 4, revisionReadFeedback: available => { gmHints.push(available); return available ? 'REVISION CHECKPOINT' : 'REVISION FINAL'; } });
  assert.equal(gm.ok, true, gm.error);
  assert.deepEqual(gmHints, [true, false]);
  assert.equal(gmFetch.calls.length, 3);
  assert.match(gmFetch.calls[1].body.contents.at(-1).parts.at(-1).text, /REVISION CHECKPOINT/);
  assert.match(gmFetch.calls[2].body.contents.at(-1).parts.at(-1).text, /REVISION FINAL/);
  assert.equal(gmFetch.calls[2].body.tools, undefined);
});

test('tool-call budget exhaustion is distinct from a turn-limit stop in both providers', async () => {
  const dsFetch = scriptedFetch([deepseekReply({ toolCalls: Array.from({ length: 13 }, (_, i) => ({ id: String(i), type: 'function', function: { name: 'Glob', arguments: '{}' } })) })]);
  const gmFetch = scriptedFetch([response({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: Array.from({ length: 13 }, () => ({ functionCall: { name: 'Glob', args: {} } })) } }] })]);
  const ds = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env, fetchImpl: dsFetch, maxTurns: 3 });
  const gm = await runGemini({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: { GEMINI_API_KEY: 'k' }, fetchImpl: gmFetch, maxTurns: 3 });
  for (const outcome of [ds, gm]) {
    assert.equal(outcome.errorKind, 'turns');
    assert.equal(outcome.meta.exploration_stop_reason, 'tool_call_limit');
    assert.equal(outcome.meta.num_turns, 1);
  }
});

test('OpenCode Go: low-effort exploration, thinking disabled on every tool-disabled request', async () => {
  const goEnv = { OPENCODE_GO_API_KEY: 'go-key', DEEPSEEK_BASE_URL: OPENCODE_GO_BASE_URL, DEEPSEEK_REASONING_EFFORT: '' };
  const read = () => deepseekReply({ toolCalls: [{ id: 'c', type: 'function', function: { name: 'Read', arguments: '{"file_path":"src/a.js"}' } }] });
  const good = () => deepseekReply({ content: JSON.stringify(VALID) });
  const run = async (replies, extra = {}) => {
    const f = scriptedFetch(replies);
    const r = await runDeepSeek({ prompt: 'p', schema: RESULT_SCHEMA, toolGateway: gateway(), env: goEnv, fetchImpl: f, maxTurns: 6, ...extra });
    assert.equal(r.ok, true, r.error);
    return { r, bodies: f.calls.map((c) => c.body) };
  };
  const assertExplore = (body, effort = 'low') => {
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.reasoning_effort, effort);
    assert.equal(body.tool_choice, undefined);
  };
  const assertClosed = (body) => {
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.ok(!('reasoning_effort' in body));
    assert.equal(body.tool_choice, 'none');
    assert.deepEqual(body.response_format, { type: 'json_object' });
  };

  // Forced finish: four exploration turns, then the reserved final request.
  const forced = await run([read(), read(), read(), read(), good()]);
  assert.equal(forced.bodies.length, 5);
  for (const body of forced.bodies) assert.equal(body.max_tokens, 32_768);
  forced.bodies.slice(0, 4).forEach((b) => assertExplore(b));
  assertClosed(forced.bodies[4]);
  assert.equal(forced.r.meta.final_effort, 'none');

  // Voluntary valid answer: no extra request.
  const voluntary = await run([good()]);
  assert.equal(voluntary.bodies.length, 1);
  assertExplore(voluntary.bodies[0]);

  // Non-JSON voluntary answer, then truncated final, then recovery.
  const recovery = await run([deepseekReply({ content: 'done' }), deepseekReply({ content: '{', finish: 'length' }), good()]);
  assert.equal(recovery.bodies.length, 3);
  recovery.bodies.slice(1).forEach(assertClosed);

  // A single-turn tool-disabled request runs with thinking and tools closed.
  const repair = await run([good()], { maxTurns: 1 });
  assert.equal(repair.bodies.length, 1);
  assertClosed(repair.bodies[0]);

  // An explicit effort changes exploration only.
  const explicit = await run([deepseekReply({ content: 'done' }), good()], { env: { ...goEnv, DEEPSEEK_REASONING_EFFORT: 'high' } });
  assertExplore(explicit.bodies[0], 'high');
  assertClosed(explicit.bodies[1]);

  // Other endpoints are unchanged, including with an empty Actions variable.
  const direct = await run([deepseekReply({ content: 'done' }), good()], { env: { ...env, DEEPSEEK_REASONING_EFFORT: '' } });
  assertExplore(direct.bodies[0], 'high');
  assert.deepEqual(direct.bodies[1].thinking, { type: 'enabled' });
  assert.equal(direct.bodies[1].reasoning_effort, 'low');
});
