// The review result contract (schema_version 2). Owner: pr-bot. Consumers (agent-delivery) read docs/review-contract.md
// and tests/fixtures/review-contract.json, both pinned by commit SHA.
//
// ONE bot-authored PR comment carries the whole state as a JSON block; the commit status is its projection.
// Everything here is pure: parsing, validation, rendering, the commit-status projection and the consumer decision.

export const MARKER = '<!-- agent-delivery:v1 -->'; // locator only; the schema version lives inside the JSON
export const SCHEMA_VERSION = 2;
export const STATUS_CONTEXT = 'claude-review-bot/review';
export const BOT_LOGIN = 'jiaze-claude-review-bot[bot]';

export const MAX_ROUNDS = 3; // legacy constant; rounds are no longer a hard gate
export const MAX_ATTEMPTS = 30; // legacy constant; lifetime attempt budgets are retired
export const MAX_ADAPTIVE_ATTEMPTS = 90; // legacy constant
export const attemptLimit = (state) => state?.attempt_budget ?? MAX_ATTEMPTS;
export const STALL_LIMIT = 4; // consecutive attempts on one HEAD without new progress
export const MAX_FINDINGS = 40;
// Measured: with 40 maximal findings the single comment holds a 50,000-file bitset (~46 KB of 60 KB); 300,000 does not fit.
export const MAX_TRACKED_FILES = 100000; // physical comment-size limit, not a review policy
export const BITSET_THRESHOLD = 200; // switch from path array to bitset above this file count
const MAX_COMMENT_CHARS = 60000;

export function encodeBitset(indices, totalFiles) {
  const bytes = new Uint8Array(Math.ceil(totalFiles / 8));
  for (const idx of indices) {
    if (Number.isInteger(idx) && idx >= 0 && idx < totalFiles) bytes[idx >> 3] |= 1 << (idx & 7);
  }
  return Buffer.from(bytes).toString('base64');
}

export function decodeBitset(b64, totalFiles) {
  if (typeof b64 !== 'string') return null;
  const expectedBytes = Math.ceil(totalFiles / 8);
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== expectedBytes || buf.toString('base64') !== b64) return null;
  const set = new Set();
  for (let i = 0; i < totalFiles; i += 1) {
    if (buf[i >> 3] & (1 << (i & 7))) set.add(i);
  }
  for (let i = totalFiles; i < expectedBytes * 8; i += 1) {
    if (buf[i >> 3] & (1 << (i & 7))) return null; // stray bit outside scope
  }
  return set;
}

export function reviewedCount(state) {
  if (typeof state?.coverage_bitset === 'string' && state?.scope) {
    const decoded = decodeBitset(state.coverage_bitset, state.scope.total_files);
    if (decoded) return decoded.size;
  }
  return Array.isArray(state?.reviewed_files) ? state.reviewed_files.length : 0;
}

export const STATUSES = Object.freeze(['IN_PROGRESS', 'CHANGES_REQUESTED', 'READY', 'STOPPED']);
export const STOP_CODES = Object.freeze(['budget', 'round_limit', 'capacity', 'technical_failure', 'no_progress', 'scope_changed', 'pr_inactive', 'dispatch_failed', 'findings_overflow']);
export const SEVERITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);
export const VERIFICATIONS = Object.freeze(['OPEN', 'FIXED', 'STILL_OPEN', 'UNCERTAIN']);
export const DECISIONS = Object.freeze(['READY', 'CHANGES_REQUESTED', 'STOPPED', 'WAIT']);

const SHA_RE = /^[0-9a-f]{40}$/;
export const isBlocking = (f) => ['P0', 'P1', 'P2'].includes(f?.severity) && f?.verification !== 'FIXED';
export const normalizeLogin = (login) => String(login ?? '').replace(/\[bot\]$/i, '').toLowerCase();
export const sameRepo = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

// ---------------------------------------------------------------- validation

export function validateFinding(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return ['finding is not an object'];
  const errors = [];
  if (typeof f.id !== 'string' || !/^F\d{3,}$/.test(f.id)) errors.push('finding.id must look like F001');
  if (!SEVERITIES.includes(f.severity)) errors.push(`finding ${f.id}: bad severity`);
  if (typeof f.title !== 'string') errors.push(`finding ${f.id}: title required`);
  if (typeof f.path !== 'string' || !f.path) errors.push(`finding ${f.id}: path required`);
  if (typeof f.failure_path !== 'string') errors.push(`finding ${f.id}: failure_path required`);
  else if (f.severity !== 'P3' && !f.failure_path.trim()) errors.push(`finding ${f.id}: P0-P2 needs a non-empty failure_path`);
  if (!VERIFICATIONS.includes(f.verification)) errors.push(`finding ${f.id}: bad verification`);
  if (f.checked_head_sha !== null && !(typeof f.checked_head_sha === 'string' && SHA_RE.test(f.checked_head_sha))) errors.push(`finding ${f.id}: checked_head_sha must be a SHA or null`);
  return errors;
}

// -> { ok, errors }. `expected` binds the document to the repository and pull request it is read for.
export function validateState(state, expected = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return { ok: false, errors: ['state is not an object'] };
  const errors = [];
  if (state.schema_version !== SCHEMA_VERSION) errors.push('unsupported schema_version');
  if (typeof state.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(state.repo)) errors.push('repo must be owner/repo');
  else if (expected.repo && !sameRepo(state.repo, expected.repo)) errors.push('state belongs to a different repository');
  if (!Number.isInteger(state.pr_number) || state.pr_number < 1) errors.push('pr_number must be a positive integer');
  else if (expected.prNumber != null && state.pr_number !== Number(expected.prNumber)) errors.push('state belongs to a different pull request');
  if (typeof state.head_sha !== 'string' || !SHA_RE.test(state.head_sha)) errors.push('head_sha must be a full commit SHA');
  if (!STATUSES.includes(state.status)) errors.push('bad status');
  if (typeof state.reason !== 'string' || !state.reason.trim()) errors.push('reason required');
  if (!Number.isInteger(state.completed_rounds) || state.completed_rounds < 0) errors.push('completed_rounds out of range');
  if (state.completed_head_sha !== null && !(typeof state.completed_head_sha === 'string' && SHA_RE.test(state.completed_head_sha))) errors.push('completed_head_sha must be a SHA or null');
  if (state.completed_rounds === 0 && state.completed_head_sha !== null) errors.push('completed_head_sha without a completed round');
  // completed_rounds > 0 with a null completed_head_sha is valid: the last concluded round is being redone because its diff changed.
  if (state.attempt_budget !== undefined && (!Number.isInteger(state.attempt_budget) || state.attempt_budget < 0)) errors.push('attempt_budget out of range');
  if (!Number.isInteger(state.attempts_used) || state.attempts_used < 0) errors.push('attempts_used out of range');
  if (!Number.isInteger(state.stalled_attempts) || state.stalled_attempts < 0) errors.push('stalled_attempts must be a non-negative integer');
  const scope = state.scope;
  if (!scope || typeof scope !== 'object' || !SHA_RE.test(scope.merge_base_sha ?? '') || !/^[0-9a-f]{64}$/.test(scope.files_sha256 ?? '')
    || !Number.isInteger(scope.total_files) || scope.total_files < 0 || !Number.isInteger(scope.skipped_files) || scope.skipped_files < 0) errors.push('scope is malformed');
  if (scope?.requirements_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(scope.requirements_sha256)) errors.push('scope requirements digest is malformed');
  const baseline = state.completed_baseline;
  if (baseline !== undefined) {
    if (!baseline || baseline.head_sha !== state.completed_head_sha || !SHA_RE.test(baseline.head_sha ?? '') || !SHA_RE.test(baseline.merge_base_sha ?? '') || !/^[0-9a-f]{64}$/.test(baseline.files_sha256 ?? '') || !/^[0-9a-f]{64}$/.test(baseline.requirements_sha256 ?? '') || !Number.isInteger(baseline.total_files) || baseline.total_files < 0 || !Number.isInteger(baseline.skipped_files) || baseline.skipped_files < 0 || !['full', 'revision'].includes(baseline.review_kind)) errors.push('completed_baseline is malformed');
    else {
      if (state.head_sha === state.completed_head_sha && (!scope || ['merge_base_sha', 'files_sha256', 'requirements_sha256', 'total_files', 'skipped_files'].some(k => scope[k] !== baseline[k]))) errors.push('completed baseline differs from concluded scope');
      if (baseline.review_kind === 'revision' && (!SHA_RE.test(baseline.revision_from_sha ?? '') || baseline.revision_from_sha === baseline.head_sha || !Array.isArray(baseline.reviewed_paths) || !baseline.reviewed_paths.length || baseline.reviewed_paths.length > 10 || baseline.reviewed_paths.length >= baseline.total_files || new Set(baseline.reviewed_paths).size !== baseline.reviewed_paths.length || baseline.reviewed_paths.some(p => typeof p !== 'string' || !p) || typeof baseline.impact_evidence !== 'string' || !baseline.impact_evidence.trim() || !Array.isArray(baseline.impact_checked_paths) || !baseline.impact_checked_paths.length || baseline.impact_checked_paths.some(p => typeof p !== 'string' || !p))) errors.push('revision baseline lacks impact proof');
    }
  }
  if (!Array.isArray(state.reviewed_files) || state.reviewed_files.some((p) => typeof p !== 'string' || !p)) errors.push('reviewed_files must be a path array');
  else if (scope && state.reviewed_files.length > scope.total_files) errors.push('reviewed_files exceeds the scope');
  if (state.coverage_bitset !== undefined) {
    if (!scope || decodeBitset(state.coverage_bitset, scope.total_files) === null) errors.push('coverage_bitset is malformed');
    if (Array.isArray(state.reviewed_files) && state.reviewed_files.length > 0) errors.push('coverage_bitset and reviewed_files cannot both carry paths');
  }
  if (state.partial_spans !== undefined) {
    if (!state.partial_spans || typeof state.partial_spans !== 'object' || Array.isArray(state.partial_spans)) errors.push('partial_spans must be an object');
    else if (scope) {
      for (const [k, spans] of Object.entries(state.partial_spans)) {
        const idx = Number(k);
        if (!/^\d+$/.test(k) || idx < 0 || idx >= scope.total_files || !Array.isArray(spans)
            || spans.some((s) => !Array.isArray(s) || s.length !== 2 || !Number.isInteger(s[0]) || !Number.isInteger(s[1]) || s[0] < 1 || s[1] < s[0])) {
          errors.push(`partial_spans entry ${k} is malformed`);
        }
      }
    }
  }
  if (state.unit_failures !== undefined) {
    if (!state.unit_failures || typeof state.unit_failures !== 'object' || Array.isArray(state.unit_failures)) errors.push('unit_failures must be an object');
    else if (scope) {
      for (const [k, n] of Object.entries(state.unit_failures)) {
        if (!/^\d+$/.test(k) || Number(k) >= scope.total_files || !Number.isInteger(n) || n < 1) errors.push(`unit_failures entry ${k} is malformed`);
      }
    }
  }
  if (!Array.isArray(state.findings)) errors.push('findings must be an array');
  else {
    if (state.findings.length > MAX_FINDINGS) errors.push('too many findings');
    const seen = new Set();
    for (const f of state.findings) {
      errors.push(...validateFinding(f));
      if (f?.id && seen.has(f.id)) errors.push(`duplicate finding id ${f.id}`);
      seen.add(f?.id);
    }
  }
  if (state.stop_code !== undefined && (state.status !== 'STOPPED' || !STOP_CODES.includes(state.stop_code))) errors.push('bad stop_code');
  if (state.continuation_pending !== undefined && (state.continuation_pending !== true || state.status !== 'IN_PROGRESS')) errors.push('bad continuation_pending');
  if (errors.length === 0) {
    const blocking = state.findings.some(isBlocking);
    const concluded = state.completed_head_sha === state.head_sha;
    if (concluded && scope.requirements_sha256 && !baseline) errors.push('a new completed scope requires a trusted completed baseline');
    if (state.status === 'READY' && (!concluded || blocking)) errors.push('READY needs a completed round on this HEAD and no unresolved P0-P2');
    if (state.status === 'CHANGES_REQUESTED' && (!concluded || !blocking || state.completed_rounds < 1)) errors.push('CHANGES_REQUESTED needs a completed round on this HEAD with a blocking finding');
    if (state.status === 'IN_PROGRESS' && (state.attempts_used < 1 || typeof state.claimed_at !== 'string')) errors.push('IN_PROGRESS must have a recorded attempt');
    if (state.continuation_pending && (concluded || state.stalled_attempts >= STALL_LIMIT || reviewedCount(state) >= scope.total_files)) errors.push('continuation requires unfinished work and progress');
    if (concluded && (reviewedCount(state) > 0 || (state.partial_spans && Object.keys(state.partial_spans).length > 0))) errors.push('a completed round carries no partial progress');
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------- comment <-> state

const safeText = (value, max) => String(value ?? '').replace(/<!--/g, '<​!--').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').slice(0, max);

export function renderComment(input) {
  // attempt_budget is a retired field: never emit it, so a consumer that still enforces attempts_used <= attempt_budget cannot reject a legitimate result.
  const { attempt_budget, ...state } = input; // eslint-disable-line no-unused-vars
  const head = (extra, compact = false) => [
    MARKER, '```json', compact ? JSON.stringify(state) : JSON.stringify(state, null, 2), '```', '',
    `**Review: ${state.status}** (rounds ${state.completed_rounds}, attempts ${state.attempts_used}, HEAD \`${state.head_sha.slice(0, 12)}\`)`,
    '', safeText(state.reason, 800), ...extra,
  ];
  const covered = reviewedCount(state);
  const pending = state.scope.total_files - covered;
  const partialCount = state.partial_spans ? Object.keys(state.partial_spans).length : 0;
  const progress = state.status !== 'IN_PROGRESS' && !covered && !partialCount ? [] : state.completed_head_sha === state.head_sha ? []
    : [`Coverage in progress: ${covered}/${state.scope.total_files} file(s) reviewed${partialCount ? ` (${partialCount} segmented in progress)` : ''}${pending > 0 ? `, ${pending} remaining` : ''}.`];
  const isStaleP3 = (f) => f.severity === 'P3' && f.checked_head_sha !== state.head_sha;
  const table = state.findings.length
    ? ['', '| ID | Severity | State | Path | Failure path |', '| --- | --- | --- | --- | --- |',
      ...state.findings.map((f) => `| ${f.id} | ${f.severity} | ${isStaleP3(f) ? 'NOT_RECHECKED' : f.verification} | \`${safeText(f.path, 120).replace(/`/g, "'")}\` | ${safeText(f.failure_path || f.title, 200)} |`),
      '', 'P3 items are suggestions and never block. This comment is generated from the JSON above.',
      ...(state.findings.some(isStaleP3) ? ['NOT_RECHECKED: a historical P3 was not verified on this HEAD; it is neither confirmed open nor confirmed fixed.'] : [])]
    : [];
  const progBlock = progress.length ? ['', ...progress] : [];
  let text = `${head([...progBlock, ...table]).join('\n')}\n`;
  if (text.length > MAX_COMMENT_CHARS) text = `${head(progBlock).join('\n')}\n`; // JSON stays complete; the table is only a view
  if (text.length > MAX_COMMENT_CHARS) text = `${head([...progBlock, ...table], true).join('\n')}\n`;
  if (text.length > MAX_COMMENT_CHARS) text = `${head(progBlock, true).join('\n')}\n`;
  if (text.length > MAX_COMMENT_CHARS) throw new Error('review state does not fit in one comment');
  return text;
}

export function parseComment(body) {
  if (typeof body !== 'string') return null;
  const text = body.replace(/^﻿/, '').trimStart();
  if (!text.startsWith(MARKER)) return null;
  const match = /^\s*```json\r?\n([\s\S]*?)\r?\n```/.exec(text.slice(MARKER.length));
  if (!match) return { error: 'marker is not followed by a JSON code block' };
  try { return { value: JSON.parse(match[1]) }; } catch { return { error: 'state JSON does not parse' }; }
}

// Reads the authoritative state from a PR's conversation comments ({ id, source, login, type, body }). Only comments
// authored by the bot identity count: a body's own claims prove nothing.
// -> { kind: 'none' | 'ok' | 'invalid' | 'conflict' | 'legacy', state?, commentId?, reason?, ignoredForged }
// 'legacy' = a bot comment carrying a pre-v2 document (only the one-time migration looks at it).
export function readState(records, { botLogin = BOT_LOGIN, repo, prNumber } = {}) {
  const bot = normalizeLogin(botLogin);
  let ignoredForged = 0;
  const valid = []; const broken = []; const legacy = [];
  for (const record of records ?? []) {
    if (record?.source && record.source !== 'issue') continue;
    const parsed = parseComment(record?.body);
    if (!parsed) continue;
    if (normalizeLogin(record.login) !== bot || String(record.type ?? '').toLowerCase() !== 'bot') { ignoredForged += 1; continue; }
    if (parsed.error) { broken.push({ id: String(record.id), reason: parsed.error }); continue; }
    if (parsed.value?.schema_version === 1) { legacy.push({ id: String(record.id), state: parsed.value }); continue; }
    const check = validateState(parsed.value, { repo, prNumber });
    if (!check.ok) { broken.push({ id: String(record.id), reason: check.errors[0] }); continue; }
    valid.push({ id: String(record.id), state: parsed.value });
  }
  const total = valid.length + broken.length + legacy.length;
  if (total === 0) return { kind: 'none', ignoredForged };
  if (total > 1) return { kind: 'conflict', reason: `${total} review state comments from the bot; refusing to guess which one is current`, ignoredForged };
  if (legacy.length) return { kind: 'legacy', reason: 'review state is in the retired schema_version 1 format; run the one-time migration', commentId: legacy[0].id, legacy: legacy[0].state, ignoredForged };
  if (broken.length) return { kind: 'invalid', reason: `review state comment is not trustworthy: ${broken[0].reason}`, commentId: broken[0].id, ignoredForged };
  return { kind: 'ok', state: valid[0].state, commentId: valid[0].id, ignoredForged };
}

// ---------------------------------------------------------------- projections and consumers

export function commitStatusFor(state) {
  const tag = `rounds ${state.completed_rounds}`;
  switch (state.status) {
    case 'READY': return { state: 'success', description: `Review READY (${tag})` };
    case 'CHANGES_REQUESTED': return { state: 'failure', description: `Review: changes requested (${tag})` };
    case 'IN_PROGRESS': return { state: 'pending', description: `Review ${state.continuation_pending ? 'continuing' : 'running'} (${reviewedCount(state)}/${state.scope.total_files} files, ${tag})` };
    default: return { state: 'error', description: `Review stopped: ${state.reason}`.slice(0, 140) };
  }
}

// What a consumer concludes from one comment, given context obtained independently of it: repo, PR number, its local
// HEAD and the remote's current HEAD (and, when it knows it, the PR's current merge-base). Nothing absent, stale, forged
// or inconsistent is ever READY. A READY/CHANGES_REQUESTED describes one scope: if its merge-base is not the current one
// it is WAIT. A trusted STOPPED for the current HEAD is always reported, whatever scope it last reviewed: the bot has
// stopped and said why, and waiting for it would never end.
export function evaluateComment({ repo, prNumber, localHead, currentHead, currentMergeBase, authorLogin, authorType, body, botLogin = BOT_LOGIN }) {
  const read = readState(body ? [{ source: 'issue', id: '0', login: authorLogin, type: authorType, body }] : [], { botLogin, repo, prNumber });
  if (read.kind !== 'ok') return { trusted: false, decision: 'WAIT' };
  const { state } = read;
  if (state.head_sha !== currentHead || state.head_sha !== localHead) return { trusted: true, decision: 'WAIT' };
  if (state.status === 'IN_PROGRESS') return { trusted: true, decision: 'WAIT' };
  if (state.status !== 'STOPPED' && currentMergeBase && state.scope.merge_base_sha !== currentMergeBase) return { trusted: true, decision: 'WAIT' };
  return { trusted: true, decision: state.status };
}
