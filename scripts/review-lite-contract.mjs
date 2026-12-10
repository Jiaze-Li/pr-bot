import crypto from 'node:crypto';
import {
  MARKER, STATUS_CONTEXT, BOT_LOGIN, MAX_FINDINGS, MAX_COMMENT_CHARS, SEVERITIES,
  normalizeLogin, sameRepo, safeText, parseComment,
} from './shared-contract.mjs';

export { MARKER, STATUS_CONTEXT, BOT_LOGIN, MAX_FINDINGS, SEVERITIES, normalizeLogin, sameRepo, parseComment };
export const SCHEMA_VERSION_V3 = 3;
export const STATUSES_V3 = Object.freeze(['IN_PROGRESS', 'CHANGES_REQUESTED', 'READY', 'STOPPED']);
export const STOP_CODES_V3 = Object.freeze(['execution_failed', 'time_limit', 'findings_overflow', 'scope_changed', 'pr_inactive']);
export const VERIFICATIONS_V3 = Object.freeze(['OPEN', 'FIXED', 'STILL_OPEN', 'REFUTED', 'UNVERIFIED']);
export const EVIDENCE_STATUSES = Object.freeze(['used', 'absent', 'stale', 'oversized', 'invalid']);
export const WARNING_CODES = Object.freeze([
  'malformed_output', 'output_normalized', 'format_repair', 'partial_declared',
  'batch_failed', 'fallback_used', 'provider_unavailable', 'provider_error', 'timeout', 'slow_run',
]);
export const FIELD_LIMITS = Object.freeze({ title: 200, path: 260, failure_path: 300, note: 200, reason: 500, detail: 120 });
export const MAX_P3_ENTRIES = 20;
export const CLOSED_TEXT_MAX = 80;
export const MAX_BATCHES = 8;
export const MAX_EXECUTIONS = 16;
export const MAX_UNASSIGNED_PATHS = 15;
export const MAX_FAILED_PATHS = 10;
export const MAX_NOT_EXAMINED_PATHS = 10;
export const DISPLAY_PATH_MAX = 100;
export const REQUIREMENTS_CHAR_LIMIT = 8000;
export const EVIDENCE_CHAR_LIMIT = 4000;

const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const REPORT_BEGIN = '<!-- pr-bot:report:begin -->';
const REPORT_END = '<!-- pr-bot:report:end -->';
const VERIF_BEGIN_RE = /<!--\s*pr-bot:verification:begin(?:\s+head=([^\s>]+))?\s*-->/g;
const VERIF_END = '<!-- pr-bot:verification:end -->';
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const countLit = (text, s) => (s ? text.split(s).length - 1 : 0);
const isNonNegInt = (n) => Number.isInteger(n) && n >= 0;
export const isBlockingV3 = (f) => ['P0', 'P1', 'P2'].includes(f?.severity) && !['FIXED', 'REFUTED'].includes(f?.verification);

export function extractRequirementsAndEvidence(pr, headSha) {
  const title = String(pr?.title ?? '');
  const rawBody = String(pr?.body ?? '');
  const bi = rawBody.indexOf(REPORT_BEGIN);
  const ei = rawBody.indexOf(REPORT_END);
  const wellFormed = countLit(rawBody, REPORT_BEGIN) === 1 && countLit(rawBody, REPORT_END) === 1 && bi >= 0 && ei > bi;
  const reportRegion = wellFormed ? rawBody.slice(bi + REPORT_BEGIN.length, ei) : null;
  const contract = wellFormed ? `${rawBody.slice(0, bi)}${rawBody.slice(ei + REPORT_END.length)}`.trim() : rawBody.trim();
  const requirements_sha256 = sha256(JSON.stringify([title, contract]));
  const requirements_truncated = contract.length > REQUIREMENTS_CHAR_LIMIT;
  const requirementsText = contract.slice(0, REQUIREMENTS_CHAR_LIMIT);

  let evidence = { status: 'absent' };
  let evidenceText = '';
  const hasVerifOutside = [...contract.matchAll(VERIF_BEGIN_RE)].length > 0 || contract.includes(VERIF_END);
  if (hasVerifOutside || (!wellFormed && ([...rawBody.matchAll(VERIF_BEGIN_RE)].length > 0 || rawBody.includes(VERIF_END)))) {
    evidence = { status: 'invalid' };
  } else if (reportRegion !== null) {
    const begins = [...reportRegion.matchAll(VERIF_BEGIN_RE)];
    const ends = countLit(reportRegion, VERIF_END);
    if (begins.length === 0 && ends === 0) evidence = { status: 'absent' };
    else if (begins.length !== 1 || ends !== 1) evidence = { status: 'invalid' };
    else {
      const m = begins[0];
      const vStart = m.index + m[0].length;
      const vEnd = reportRegion.indexOf(VERIF_END);
      const declaredHead = m[1] ?? '';
      if (vEnd < vStart || !SHA40_RE.test(declaredHead)) evidence = { status: 'invalid' };
      else if (declaredHead !== headSha) evidence = { status: 'stale' };
      else {
        const content = reportRegion.slice(vStart, vEnd).trim();
        if (content.length > EVIDENCE_CHAR_LIMIT) evidence = { status: 'oversized' };
        else { evidence = { status: 'used', sha256: sha256(content) }; evidenceText = content; }
      }
    }
  }
  return { title, contract, requirementsText, requirements_sha256, requirements_truncated, evidence, evidenceText };
}

export function validateV3Finding(f) {
  if (!f || typeof f !== 'object') return 'finding must be an object';
  if (typeof f.id !== 'string' || !f.id) return 'finding.id must be a non-empty string';
  if (!SEVERITIES.includes(f.severity)) return `invalid severity ${f.severity}`;
  if (typeof f.title !== 'string' || !f.title || f.title.length > FIELD_LIMITS.title) return 'invalid finding.title';
  if (typeof f.path !== 'string' || !f.path || f.path.length > FIELD_LIMITS.path) return 'invalid finding.path';
  if (typeof f.failure_path !== 'string' || f.failure_path.length > FIELD_LIMITS.failure_path) return 'invalid finding.failure_path';
  if (!VERIFICATIONS_V3.includes(f.verification)) return `invalid verification ${f.verification}`;
  if (!SHA40_RE.test(f.checked_head_sha ?? '')) return 'invalid finding.checked_head_sha';
  if (f.note !== undefined && (typeof f.note !== 'string' || f.note.length > FIELD_LIMITS.note)) return 'invalid finding.note';
  if (['FIXED', 'REFUTED'].includes(f.verification) && (!f.note || !f.note.trim())) return `${f.verification} finding requires a non-empty note`;
  return null;
}

function validateCoverage(cov, batches, status) {
  if (!cov || typeof cov !== 'object' || !['full', 'partial'].includes(cov.kind)) return 'invalid coverage';
  for (const k of ['files_total', 'files_assigned', 'files_unassigned', 'files_failed', 'bytes_total', 'bytes_unassigned']) {
    if (!isNonNegInt(cov[k])) return `invalid coverage.${k}`;
  }
  if (cov.files_assigned + cov.files_unassigned + cov.files_failed !== cov.files_total) return 'coverage file counts do not add up';
  if (cov.bytes_unassigned > cov.bytes_total) return 'coverage.bytes_unassigned exceeds bytes_total';
  for (const [k, max] of [['unassigned_paths', MAX_UNASSIGNED_PATHS], ['failed_paths', MAX_FAILED_PATHS], ['not_examined_paths', MAX_NOT_EXAMINED_PATHS]]) {
    if (!Array.isArray(cov[k]) || cov[k].length > max || cov[k].some((p) => typeof p !== 'string' || p.length > DISPLAY_PATH_MAX)) return `invalid coverage.${k}`;
  }
  if (cov.kind === 'full' && (cov.files_unassigned > 0 || cov.files_failed > 0 || cov.unassigned_paths.length > 0 || cov.failed_paths.length > 0 || cov.not_examined_paths.length > 0 || batches.failed > 0 || batches.partial > 0)) {
    return 'coverage.kind cannot be full when unassigned/failed/not_examined files or failed/partial batches exist';
  }
  if (['READY', 'CHANGES_REQUESTED'].includes(status) && cov.files_total > 0 && batches.total === 0) return 'reviewable files with no started batch';
  return null;
}

// Current concluded full-scope review: coverage must account for exactly the reviewable scope files.
// Kept separate from validateV3State so stale/wrong-scope comments still resolve to non-fatal WAIT first.
export function fullScopeCountError(state) {
  if (!['READY', 'CHANGES_REQUESTED'].includes(state?.status) || state.review?.kind !== 'full') return null;
  const sc = state.scope; const cov = state.coverage;
  if (!cov || !sc) return null;
  return cov.files_total === sc.total_files - sc.skipped_files ? null
    : 'full review coverage.files_total does not match scope.total_files - scope.skipped_files';
}

export function validateV3State(state, expected = {}) {
  if (!state || typeof state !== 'object') return 'state is not an object';
  if (state.schema_version !== SCHEMA_VERSION_V3) return `unsupported schema_version ${state.schema_version}`;
  if (typeof state.repo !== 'string' || !state.repo.includes('/')) return 'invalid repo';
  if (expected.repo && !sameRepo(state.repo, expected.repo)) return `wrong repo ${state.repo}`;
  if (!Number.isInteger(state.pr_number) || state.pr_number <= 0) return 'invalid pr_number';
  if (expected.prNumber && state.pr_number !== expected.prNumber) return `wrong pr_number ${state.pr_number}`;
  if (!SHA40_RE.test(state.head_sha ?? '')) return 'invalid head_sha';
  if (!STATUSES_V3.includes(state.status)) return `unknown status ${state.status}`;
  if (typeof state.reason !== 'string' || !state.reason || state.reason.length > FIELD_LIMITS.reason) return 'invalid reason';
  if (typeof state.run_id !== 'string' || !state.run_id) return 'invalid run_id';
  if (typeof state.updated_at !== 'string' || Number.isNaN(Date.parse(state.updated_at))) return 'invalid updated_at';

  const sc = state.scope;
  if (!sc || typeof sc !== 'object' || !SHA40_RE.test(sc.merge_base_sha ?? '') || !SHA64_RE.test(sc.requirements_sha256 ?? '')
    || typeof sc.requirements_truncated !== 'boolean' || !SHA64_RE.test(sc.files_sha256 ?? '')
    || !isNonNegInt(sc.total_files) || !isNonNegInt(sc.skipped_files) || sc.skipped_files > sc.total_files) return 'invalid scope';

  const rev = state.review;
  if (!rev || typeof rev !== 'object' || !['full', 'incremental'].includes(rev.kind)) return 'invalid review.kind';
  if (rev.kind === 'incremental' && (!SHA40_RE.test(rev.from_sha ?? '') || rev.from_sha === state.head_sha)) return 'invalid review.from_sha';
  if (rev.kind === 'full' && rev.from_sha !== undefined) return 'full review must not set from_sha';

  const b = state.batches;
  if (!b || typeof b !== 'object' || !['total', 'usable', 'partial', 'failed'].every((k) => isNonNegInt(b[k]))) return 'invalid batches';
  if (b.total > MAX_BATCHES) return `batches.total ${b.total} exceeds ${MAX_BATCHES}`;
  const concluded = ['READY', 'CHANGES_REQUESTED'].includes(state.status);
  if (concluded) {
    if (b.usable + b.failed !== b.total) return 'batches usable + failed != total';
    if (rev.kind === 'incremental' && b.total !== 1) return 'incremental review must have batches.total === 1';
    const covErr = validateCoverage(state.coverage, b, state.status);
    if (covErr) return covErr;
    if (state.coverage.files_total > 0 && b.usable === 0) return 'usable == 0 for reviewable files';
  } else if (state.coverage !== undefined) {
    const covErr = validateCoverage(state.coverage, b, state.status);
    if (covErr) return covErr;
  }

  if (state.execution !== undefined) {
    const ex = state.execution;
    if (!ex || typeof ex !== 'object' || !isNonNegInt(ex.elapsed_seconds) || !Array.isArray(ex.warnings)) return 'invalid execution';
    for (const w of ex.warnings) {
      if (!w || !WARNING_CODES.includes(w.code) || !Number.isInteger(w.count) || w.count < 1) return 'invalid execution warning';
      if (w.detail !== undefined && (typeof w.detail !== 'string' || w.detail.length > FIELD_LIMITS.detail)) return 'invalid warning detail';
    }
  }
  const ev = state.evidence;
  if (!ev || typeof ev !== 'object' || !EVIDENCE_STATUSES.includes(ev.status) || (ev.status === 'used' && !SHA64_RE.test(ev.sha256 ?? ''))) return 'invalid evidence';
  if (!Array.isArray(state.findings)) return 'findings must be an array';

  const ids = new Set();
  let openCount = 0; let p3Count = 0;
  for (const f of state.findings) {
    const ferr = validateV3Finding(f);
    if (ferr) return ferr;
    if (ids.has(f.id)) return `duplicate finding id ${f.id}`;
    ids.add(f.id);
    if (f.severity === 'P3') p3Count += 1; else if (isBlockingV3(f)) openCount += 1;
  }
  if (openCount > MAX_FINDINGS) return `too many unresolved P0-P2 findings (${openCount})`;
  if (p3Count > MAX_P3_ENTRIES) return `too many P3 findings (${p3Count})`;

  const hasBlocker = state.findings.some(isBlockingV3);
  if (state.status === 'READY' && hasBlocker) return 'READY with open blocker';
  if (state.status === 'CHANGES_REQUESTED' && !hasBlocker) return 'CHANGES_REQUESTED without open blocker';
  if (state.status !== 'STOPPED' && state.stop_code !== undefined) return 'stop_code only allowed on STOPPED';
  if (state.status === 'STOPPED' && !STOP_CODES_V3.includes(state.stop_code)) return `invalid stop_code ${state.stop_code}`;
  if (state.status === 'STOPPED' && state.stop_code === 'findings_overflow') {
    if (!Number.isInteger(state.omitted_blockers) || state.omitted_blockers < 1) return 'findings_overflow requires omitted_blockers >= 1';
  } else if (state.omitted_blockers !== undefined) return 'omitted_blockers only allowed on STOPPED findings_overflow';
  if (state.pending_omitted !== undefined) {
    if (!Number.isInteger(state.pending_omitted) || state.pending_omitted < 1) return 'invalid pending_omitted';
    if (state.status === 'READY') return 'READY while omitted blockers are pending a full review';
  }
  return null;
}

export function commitStatusForV3(state) {
  if (state.status === 'READY') {
    const cov = state.coverage;
    if (cov?.kind === 'partial') {
      const parts = [];
      if (cov.files_unassigned > 0) parts.push(`${cov.files_unassigned} of ${cov.files_total} files not assigned`);
      if (state.batches.failed > 0) parts.push(`${state.batches.failed} batch${state.batches.failed > 1 ? 'es' : ''} failed`);
      if (state.batches.partial > 0) parts.push(`${state.batches.partial} batch${state.batches.partial > 1 ? 'es' : ''} partial`);
      return { state: 'success', description: `READY · partial review: ${parts.join(', ') || 'partial'}`.slice(0, 140) };
    }
    return { state: 'success', description: `READY · ${state.review.kind} review`.slice(0, 140) };
  }
  if (state.status === 'CHANGES_REQUESTED') return { state: 'failure', description: `CHANGES_REQUESTED · ${state.findings.filter(isBlockingV3).length} open blocker(s)`.slice(0, 140) };
  if (state.status === 'STOPPED') return { state: 'error', description: `STOPPED (${state.stop_code})`.slice(0, 140) };
  return { state: 'pending', description: `IN_PROGRESS · ${state.batches.usable}/${state.batches.total} batch(es)`.slice(0, 140) };
}

function formatCoverageLine(state) {
  const c = state.coverage;
  if (!c) return '';
  if (c.kind === 'full') return `Coverage: full (${c.files_assigned} of ${c.files_total} files, ${state.batches.usable}/${state.batches.total} batches).`;
  const bits = [`${c.files_assigned}/${c.files_total} assigned`];
  if (c.files_unassigned > 0) bits.push(`${c.files_unassigned} unassigned`);
  if (c.files_failed > 0) bits.push(`${c.files_failed} failed`);
  if (state.batches.partial > 0) bits.push(`${state.batches.partial} batch partial`);
  return `Coverage: partial (${bits.join(', ')}).`;
}

export function renderV3Comment(input) {
  const build = (state, { includeTable = true, compact = false } = {}) => {
    const ws = state.execution?.warnings ?? [];
    const banner = ws.length
      ? `> **${state.status} · execution notices** — ${safeText(ws.map((w) => w.detail || `${w.code}${w.count > 1 ? ` x${w.count}` : ''}`).join('; '), 300)} (${Math.floor((state.execution?.elapsed_seconds ?? 0) / 60)}m elapsed)`
      : null;
    const covLine = formatCoverageLine(state);
    const table = includeTable && state.findings.length ? [
      '', '| ID | Severity | State | Path | Failure path |', '| --- | --- | --- | --- | --- |',
      ...state.findings.map((f) => `| ${f.id} | ${f.severity} | ${f.verification} | \`${safeText(f.path, 120).replace(/`/g, "'")}\` | ${safeText(f.failure_path || f.title, 200)} |`),
      '', 'P3 items are suggestions and never block. This comment is generated from the JSON above.',
    ] : [];
    const lines = [
      MARKER, '```json', compact ? JSON.stringify(state) : JSON.stringify(state, null, 2), '```', '',
      `**Review: ${state.status}** (${state.review.kind}, batches ${state.batches.usable}/${state.batches.total}, HEAD \`${state.head_sha.slice(0, 12)}\`)`,
      ...(banner ? ['', banner] : []), ...(covLine ? ['', covLine] : []),
      '', safeText(state.reason, FIELD_LIMITS.reason), ...table,
    ];
    return `${lines.join('\n')}\n`;
  };
  let text = build(input, { includeTable: true, compact: false });
  if (text.length <= MAX_COMMENT_CHARS) return text;
  const p3 = input.findings.filter((f) => f.severity === 'P3');
  const trimmed = p3.length ? { ...input, findings: input.findings.filter((f) => f.severity !== 'P3'), reason: `${input.reason.slice(0, FIELD_LIMITS.reason - 40)} (${p3.length} P3 omitted)` } : input;
  for (const opts of [{ includeTable: true, compact: false }, { includeTable: false, compact: false }, { includeTable: true, compact: true }, { includeTable: false, compact: true }]) {
    text = build(trimmed, opts);
    if (text.length <= MAX_COMMENT_CHARS) return text;
  }
  // Closed history gives way to the size limit: first shortened, then the oldest evicted. Unresolved findings and
  // findings closed on this HEAD are never dropped, so a consumer can still observe how they ended.
  const isClosed = (f) => f.severity !== 'P3' && !isBlockingV3(f);
  const findings = trimmed.findings.map((f) => (isClosed(f)
    ? { ...f, title: f.title.slice(0, CLOSED_TEXT_MAX), failure_path: '', ...(f.note ? { note: f.note.slice(0, CLOSED_TEXT_MAX) } : {}) }
    : f));
  for (;;) {
    text = build({ ...trimmed, findings }, { includeTable: false, compact: true });
    if (text.length <= MAX_COMMENT_CHARS) return text;
    const oldest = findings.findIndex((f) => isClosed(f) && f.checked_head_sha !== trimmed.head_sha);
    if (oldest < 0) throw new Error('v3 review state does not fit in one comment');
    findings.splice(oldest, 1);
  }
}

export function evaluateV3Comment({
  repo, prNumber, localHead, currentHead, currentMergeBase, currentRequirementsSha256,
  authorLogin, authorType, body, botLogin = BOT_LOGIN, seenBlockerIds = [], resetObservation = false,
}) {
  if (authorType !== 'Bot' || normalizeLogin(authorLogin) !== normalizeLogin(botLogin)) return { decision: 'WAIT', fatal: false, reason: 'not authored by bot identity' };
  const parsed = parseComment(body);
  if (!parsed) return { decision: 'WAIT', fatal: false, reason: 'missing bot marker' };
  if (parsed.error) return { decision: 'WAIT', fatal: false, reason: parsed.error };
  const s = parsed.value;
  if (s?.schema_version !== SCHEMA_VERSION_V3) return { decision: 'WAIT', fatal: false, reason: `unknown schema_version ${s?.schema_version}` };
  if (!sameRepo(s.repo, repo) || s.pr_number !== prNumber) return { decision: 'WAIT', fatal: false, reason: 'comment belongs to another PR' };
  if (currentHead && s.head_sha !== currentHead) return { decision: 'WAIT', fatal: false, reason: 'comment is for another HEAD' };
  if (localHead && s.head_sha !== localHead) return { decision: 'WAIT', fatal: false, reason: 'comment does not match local HEAD' };

  const err = validateV3State(s, { repo, prNumber });
  if (err) return { decision: 'WAIT', fatal: true, reason: err };
  if (!resetObservation && seenBlockerIds.length > 0) {
    const present = new Set(s.findings.map((f) => f.id));
    const missing = seenBlockerIds.filter((id) => !present.has(id));
    if (missing.length > 0) return { decision: 'WAIT', fatal: true, reason: `previously seen blocker(s) missing: ${missing.join(', ')}` };
  }
  if (s.status === 'IN_PROGRESS') return { decision: 'WAIT', fatal: false, reason: 'review in progress' };
  if (s.status === 'STOPPED') return { decision: 'STOPPED', fatal: false, stop_code: s.stop_code, reason: s.reason, state: s };
  if (currentMergeBase && s.scope.merge_base_sha !== currentMergeBase) return { decision: 'WAIT', fatal: false, reason: 'stale merge base' };
  if (currentRequirementsSha256 && s.scope.requirements_sha256 !== currentRequirementsSha256) return { decision: 'WAIT', fatal: false, reason: 'stale requirements digest' };
  const countErr = fullScopeCountError(s);
  if (countErr) return { decision: 'WAIT', fatal: true, reason: countErr };
  return { decision: s.status, fatal: false, reason: s.reason, state: s };
}
