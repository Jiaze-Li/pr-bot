// Gemini through the generative-language REST API as the fallback review provider: the same prompt, the same
// Read/Glob/Grep declarations executed by the host gateway, and the same result schema validated before returning.
//
// Used only when the primary provider fails to execute. Nothing here decides whether a review is good enough; that
// is the executor's job. One call here is one attempt in the PR's budget, charged by the caller.
import {
  baseMeta, checkBudgetCap, createTurnTrace, estimateCostUsd, explorationDeadline, explorationTurnLimit, failure, finishReviewText, normalizeBaseUrl, num, priceFromEnv, readToolDeclarations, reviewLengthInstruction, statusClass,
} from './provider-common.mjs';

export const DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';
export const GEMINI_HOST = 'https://generativelanguage.googleapis.com';
export const MAX_CONTEXT_BYTES = 1_500_000;
const RESERVE_BYTES = 100_000;

// Gemini accepts only a subset of JSON Schema. Drop everything else (length bounds stay enforced by our validator).
const GEMINI_SCHEMA_KEYS = new Set([
  '$id', '$defs', '$ref', '$anchor', 'type', 'format', 'title', 'description', 'enum', 'items', 'prefixItems',
  'minimum', 'maximum', 'anyOf', 'oneOf', 'properties', 'additionalProperties', 'required',
  'propertyOrdering',
]);

export function toGeminiJsonSchema(value, key = null) {
  if (Array.isArray(value)) return value.map((item) => toGeminiJsonSchema(item));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    if (key === 'properties' || key === '$defs') {
      out[childKey] = toGeminiJsonSchema(childValue, childKey);
      continue;
    }
    if (!GEMINI_SCHEMA_KEYS.has(childKey)) continue;
    out[childKey] = toGeminiJsonSchema(childValue, childKey);
  }
  return out;
}

export function geminiBaseUrl(env = process.env) {
  // The API key is only ever sent to Google, or to a local test server.
  return normalizeBaseUrl(env?.GEMINI_API_BASE_URL, { fallback: GEMINI_HOST, hosts: [new URL(GEMINI_HOST).host] });
}

export function geminiModel(env = process.env) {
  return env?.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
}

export function geminiEffort(env = process.env) {
  const value = String(env?.GEMINI_THINKING_LEVEL ?? 'medium').trim();
  return ['minimal', 'low', 'medium', 'high'].includes(value) ? value : 'medium';
}

// -> { ok, structured, errorKind, error, meta }
export async function runGemini({
  prompt, schema, toolGateway, env = process.env, maxTurns = 14, maxBudgetUsd = null, timeoutMs = 8 * 60 * 1000,
  model = geminiModel(env), effort = geminiEffort(env), fetchImpl = fetch, maxOutputTokens = 32_768, signal = null, transcript = null, revisionReadFeedback = null,
}) {
  if (!toolGateway) throw new Error('a tool gateway is required: the model never gets native tools');
  const startedAt = Date.now();
  const meta = baseMeta({ provider: 'gemini', model, effort, maxTurns, startedAt, maxBudgetUsd });
  const apiKey = env?.GEMINI_API_KEY;
  if (!apiKey) return failure('config', 'GEMINI_API_KEY is not set', meta);
  let baseUrl;
  try { baseUrl = geminiBaseUrl(env); } catch (error) { return failure('config', error.message, meta); }

  const inputPrice = priceFromEnv(env, 'GEMINI_INPUT_PRICE_PER_MTOK');
  const outputPrice = priceFromEnv(env, 'GEMINI_OUTPUT_PRICE_PER_MTOK');
  const cachedPrice = priceFromEnv(env, 'GEMINI_CACHED_INPUT_PRICE_PER_MTOK');
  const trace = createTurnTrace();
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, thoughts_tokens: 0, total_tokens: 0 };
  let sawUsage = false;
  const addUsage = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    sawUsage = true;
    const prompt_ = num(raw.promptTokenCount);
    const output = num(raw.candidatesTokenCount);
    const thoughts = num(raw.thoughtsTokenCount);
    const total = num(raw.totalTokenCount);
    const cached = num(raw.cachedContentTokenCount);
    if (prompt_ !== null) usage.input_tokens += prompt_;
    if (output !== null) usage.output_tokens += output;
    if (thoughts !== null) usage.thoughts_tokens += thoughts;
    if (total !== null) usage.total_tokens += total;
    if (cached !== null) usage.cache_read_input_tokens += cached;
  };
  const finalizeMeta = (extra = {}) => {
    Object.assign(meta, extra, {
      timing: trace.summary(),
      duration_ms: Date.now() - startedAt,
      input_tokens: sawUsage ? usage.input_tokens : null,
      output_tokens: sawUsage ? usage.output_tokens : null,
      cache_read_input_tokens: sawUsage ? usage.cache_read_input_tokens : null,
      thoughts_tokens: sawUsage ? usage.thoughts_tokens : null,
      total_tokens: sawUsage ? usage.total_tokens : null,
    });
    if (sawUsage) {
      const cost = estimateCostUsd({ usage, inputPrice, outputPrice, cachedInputPrice: cachedPrice });
      if (cost !== null) { meta.cost_usd_nominal = cost; meta.cost_source = 'configured-prices'; }
    }
    meta.over_budget = Boolean(meta.usd_cap !== null && meta.cost_usd_nominal !== null && meta.cost_usd_nominal > meta.usd_cap);
    return meta;
  };

  const deadline = startedAt + Math.max(1000, timeoutMs);
  const exploreUntil = explorationDeadline(startedAt, deadline);
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const send = async (body, phase) => {
    const bodyText = JSON.stringify(body);
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_CONTEXT_BYTES) {
      throw Object.assign(new Error(`Gemini request exceeds ${MAX_CONTEXT_BYTES} bytes`), { kind: 'execution' });
    }
    const remaining = (phase === 'explore' ? exploreUntil : deadline) - Date.now();
    const stageTimeout = () => phase === 'explore' && !signal?.aborted && Date.now() < deadline;
    if (remaining <= 0 || signal?.aborted) throw Object.assign(new Error(`Gemini timed out after ${timeoutMs}ms`), { kind: 'timeout', explorationTimeout: stageTimeout() && remaining <= 0 });
    const requestTimeout = AbortSignal.timeout(Math.max(1, Math.floor(remaining)));
    let response;
    trace.begin(phase, Buffer.byteLength(bodyText, 'utf8'), Math.max(0, deadline - Date.now()));
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: bodyText,
        signal: signal ? AbortSignal.any([requestTimeout, signal]) : requestTimeout,
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      trace.end(timedOut ? 'timeout_before_headers' : 'network_error');
      throw Object.assign(new Error(timedOut ? `Gemini timed out after ${timeoutMs}ms` : `Gemini request failed: ${error?.message ?? error}`),
        { kind: timedOut ? 'timeout' : 'execution', explorationTimeout: timedOut && requestTimeout.aborted && stageTimeout() });
    }
    trace.headers(response.status);
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 300); } catch { /* body optional */ }
      trace.end(`http_${response.status}`);
      throw Object.assign(new Error(`Gemini HTTP ${response.status}: ${detail}`), { kind: statusClass(response.status), status: response.status });
    }
    try {
      const payload = await response.json();
      trace.end('ok');
      return payload;
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      trace.end(timedOut ? 'timeout_reading_body' : 'unreadable_body');
      if (timedOut) throw Object.assign(new Error(`Gemini timed out after ${timeoutMs}ms`), { kind: 'timeout', explorationTimeout: requestTimeout.aborted && stageTimeout() });
      throw Object.assign(new Error(`Gemini returned an unreadable response: ${error?.message ?? error}`), { kind: 'execution' });
    }
  };

  const noteTurn = (payload) => trace.note({
    finishReason: payload?.candidates?.[0]?.finishReason, inputTokens: payload?.usageMetadata?.promptTokenCount,
    outputTokens: payload?.usageMetadata?.candidatesTokenCount, reasoningTokens: payload?.usageMetadata?.thoughtsTokenCount,
  });
  const declarations = readToolDeclarations(toolGateway).map((decl) => ({
    name: decl.name, description: decl.description, parametersJsonSchema: toGeminiJsonSchema(decl.parameters),
  }));
  const allowed = new Set(declarations.map((d) => d.name));
  const tools = [{ functionDeclarations: declarations }];
  const thinkingConfig = { thinkingLevel: effort };
  const contents = [{ role: 'user', parts: [{ text: prompt }, ...(reviewLengthInstruction(schema) ? [{ text: reviewLengthInstruction(schema) }] : [])] }];
  let turns = 0;
  let toolCalls = 0;
  let resolvedModel = model;
  let lastCandidate = null;

  try {
    // Reserve a final answer and (when the turn budget permits) one length-only format repair.
    while (turns < explorationTurnLimit(maxTurns)) {
      if (turns > 0 && Date.now() >= exploreUntil) { meta.exploration_stop_reason = 'wall_time'; break; }
      turns += 1;
      let payload;
      try {
        payload = await send({ contents, tools, generationConfig: { thinkingConfig, maxOutputTokens } }, 'explore');
      } catch (error) {
        if (turns > 1 && error.explorationTimeout && !signal?.aborted) { meta.exploration_stop_reason = 'wall_time'; break; }
        throw error;
      }
      if (typeof payload?.modelVersion === 'string' && payload.modelVersion) resolvedModel = payload.modelVersion;
      addUsage(payload?.usageMetadata);
      noteTurn(payload);
      const budgetError = checkBudgetCap({ meta, usage, inputPrice, outputPrice, cachedInputPrice: cachedPrice });
      if (budgetError) {
        return failure('budget', budgetError, finalizeMeta({ num_turns: turns, tool_calls: toolCalls, resolved_model: resolvedModel }));
      }
      const candidate = payload?.candidates?.[0];
      meta.finish_reason = typeof candidate?.finishReason === 'string' ? candidate.finishReason.slice(0, 40) : null;
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const functionCalls = parts.filter((part) => part?.functionCall);
      // Every model part (text, functionCall, thoughtSignature) must go back verbatim in later turns.
      if (parts.length) contents.push({ role: 'model', parts: parts.map((part) => ({ ...part })) });
      if (candidate?.finishReason && ['MAX_TOKENS', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT'].includes(candidate.finishReason)) {
        if (candidate.finishReason === 'MAX_TOKENS') meta.exploration_stop_reason = 'truncated';
        return failure(candidate.finishReason === 'MAX_TOKENS' ? 'malformed' : 'execution', `Gemini stopped with finishReason=${candidate.finishReason}`,
          finalizeMeta({ num_turns: turns, tool_calls: toolCalls, resolved_model: resolvedModel }));
      }
      if (!functionCalls.length) {
        meta.exploration_stop_reason = candidate?.finishReason === 'STOP' ? 'voluntary' : 'unknown';
        lastCandidate = candidate;
        break;
      }
      if (toolCalls + functionCalls.length > maxTurns * 4) {
        meta.exploration_stop_reason = 'tool_call_limit';
        return failure('turns', `Gemini exceeded the tool call limit (${maxTurns * 4})`,
          finalizeMeta({ num_turns: turns, tool_calls: toolCalls, resolved_model: resolvedModel }));
      }
      const responses = [];
      for (const part of functionCalls) {
        toolCalls += 1;
        const { name, args, id } = part.functionCall;
        let result;
        if (!allowed.has(name)) {
          result = { ok: false, error: `Tool ${name} is not available. Only ${[...allowed].join(', ')} are supported.` };
        } else {
          result = await trace.tool(() => toolGateway.runExclusive(() => toolGateway.executeTool(name, args ?? {})));
        }
        let output = result?.ok ? String(result.content ?? '') : String(result?.error ?? 'Tool execution failed');
        const historyBytes = Buffer.byteLength(JSON.stringify(contents), 'utf8');
        const room = Math.max(2048, MAX_CONTEXT_BYTES - historyBytes - RESERVE_BYTES);
        if (Buffer.byteLength(output, 'utf8') > room) output = `${output.slice(0, Math.max(1024, Math.floor(room / 2)))}…[truncated to stay within the Gemini context limit]`;
        // Record what the model is actually given (after any clipping above) when a transcript sink is supplied.
        if (transcript) {
          const callId = id ?? `gemini-${toolCalls}`;
          transcript.calls.set(callId, { name, input: args ?? {} });
          transcript.results.push({ id: callId, bytes: Buffer.byteLength(output, 'utf8'), is_error: !result?.ok, text: output });
        }
        responses.push({ functionResponse: { name, response: { output }, ...(id ? { id } : {}) } });
      }
      if (revisionReadFeedback && turns < explorationTurnLimit(maxTurns) &&
          turns === Math.max(1, explorationTurnLimit(maxTurns) - 2)) {
        responses.push({ text: revisionReadFeedback(true) });
      }
      contents.push({ role: 'user', parts: responses });
      if (Buffer.byteLength(JSON.stringify(contents), 'utf8') >= MAX_CONTEXT_BYTES - RESERVE_BYTES) {
        meta.exploration_stop_reason = 'context_limit';
        break;
      }
    }

    meta.exploration_stop_reason ??= 'turn_limit';
    const textOf = (candidate) => (candidate?.content?.parts ?? [])
      .map((part) => (typeof part?.text === 'string' ? part.text : '')).join('').trim();
    let usedResponseJsonSchema = false;
    const request = async (instruction, responseSchema = schema) => {
      const repairing = instruction.startsWith('FORMAT REPAIR ONLY.');
      if (repairing) meta.format_repair = true;
      if (!repairing && revisionReadFeedback) instruction += '\n' + revisionReadFeedback(false);
      meta.final_effort = repairing && ['medium', 'high'].includes(effort) ? 'low' : effort;
      turns += 1;
      if (contents[contents.length - 1]?.role === 'user') contents[contents.length - 1].parts.push({ text: instruction });
      else contents.push({ role: 'user', parts: [{ text: instruction }] });
      const payload = await send({
        contents,
        generationConfig: { thinkingConfig: { thinkingLevel: meta.final_effort }, maxOutputTokens, responseMimeType: 'application/json', responseJsonSchema: toGeminiJsonSchema(responseSchema) },
      }, instruction.startsWith('FORMAT REPAIR ONLY.') ? 'repair' : 'final');
      usedResponseJsonSchema = true;
      if (typeof payload?.modelVersion === 'string' && payload.modelVersion) resolvedModel = payload.modelVersion;
      addUsage(payload?.usageMetadata);
      noteTurn(payload);
      const budgetError = checkBudgetCap({ meta, usage, inputPrice, outputPrice, cachedInputPrice: cachedPrice });
      if (budgetError) throw Object.assign(new Error(budgetError), { kind: 'budget' });
      const candidate = payload?.candidates?.[0];
      meta.finish_reason = typeof candidate?.finishReason === 'string' ? candidate.finishReason.slice(0, 40) : null;
      if (candidate?.finishReason === 'MAX_TOKENS') throw Object.assign(new Error('Gemini truncated the structured result (finishReason=MAX_TOKENS)'), { kind: 'malformed', codes: ['truncated'] });
      if (candidate?.finishReason !== 'STOP' || candidate?.content?.parts?.some((part) => part.functionCall)) {
        throw Object.assign(new Error(`Gemini did not finish the tool-disabled final review (finishReason=${candidate?.finishReason ?? 'missing'})`), { kind: 'execution' });
      }
      const parts = candidate?.content?.parts ?? [];
      if (parts.length) contents.push({ role: 'model', parts: parts.map((part) => ({ ...part })) });
      return textOf(candidate);
    };
    const result = await finishReviewText({ initialText: textOf(lastCandidate), schema, canRequest: () => turns < Math.max(1, maxTurns), request });
    const finalMeta = finalizeMeta({ num_turns: turns, tool_calls: toolCalls, resolved_model: resolvedModel, used_response_json_schema: usedResponseJsonSchema, format_repair: meta.format_repair || result.repaired === true, format_normalization: result.normalized === true });
    if (!result.ok) return failure('malformed', `Gemini structured result did not match the review schema: ${result.error}`, { ...finalMeta, rejection_codes: result.codes });
    return { ok: true, structured: result.structured, errorKind: 'none', error: null, meta: finalMeta };
  } catch (error) {
    return failure(error?.kind ?? 'execution', error?.message ?? String(error),
      finalizeMeta({ num_turns: turns, tool_calls: toolCalls, resolved_model: resolvedModel, ...(error?.status ? { http_status: error.status } : {}), ...(error?.codes ? { rejection_codes: error.codes } : {}) }));
  }
}
