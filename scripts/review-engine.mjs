// Pure review logic for contract schema_version 2: should a model run happen, how the next batch is chosen, and how
// one model result is folded into the single state document. No network, no clock unless passed in.
import { createHash } from 'node:crypto';
import { filePriority } from './review-shards.mjs';
import {
  BITSET_THRESHOLD, MAX_FINDINGS, SCHEMA_VERSION, SEVERITIES, STALL_LIMIT,
  decodeBitset, encodeBitset, isBlocking, reviewedCount,
} from './review-contract.mjs';

// A claimed attempt with no result for this long is a crashed or killed run. Above the workflow's job timeout.
export const IN_PROGRESS_TIMEOUT_MS = 50 * 60 * 1000;
// ASSUMPTION, not a measured SDK guarantee: a Read result of at most MODEL_READ_BYTES reaches a Claude model inline.
// #140 observed ~30-38 KB credited and 56-74 KB not (large results were offloaded to a file the model cannot open), so the
// Claude path caps every Gateway Read at this size and the planner budgets with it. Whether a result really reached the
// model is NOT inferred from this number: it is checked from the transcript (read-visibility.mjs) before credit is given.
export const MODEL_READ_BYTES = 32_000;
export const BATCH_LIMITS = Object.freeze({
  // One unified per-batch diff budget. There is no smaller per-file threshold that forces a HEAD-file read.
  maxFiles: 10, targetBytes: 70_000,
  // Capacity must match the call budget: one Read delivers at most MODEL_READ_BYTES including its line numbers, header and
  // footer (~1 KB reserved for them), and a model attempt keeps `reservedTurns` for orientation and writing the result.
  readChunkBytes: MODEL_READ_BYTES - 1_000, reservedTurns: 4,
});
// Bytes the model receives for a diff block: its text plus one "<n>: " prefix per line. The planner budgets with this, not
// with the raw size, so a file of many short lines is not underestimated.
export function deliveryBytes(chunk) {
  const lines = Math.max(1, chunk.endLine - chunk.startLine + 1);
  return chunk.bytes + lines * (String(chunk.endLine).length + 2);
}
export const readCallsFor = (bytes) => Math.ceil(bytes / BATCH_LIMITS.readChunkBytes);
export const maxReadCalls = (maxTurns) => Math.max(1, maxTurns - BATCH_LIMITS.reservedTurns);
// One segment may use at most half of the read-call budget, leaving the other half for context reads and finalization.
export const segmentReadCalls = (turnReads) => Math.max(1, Math.floor(turnReads / 2));
export const maxSegmentBytes = (turnReads) => segmentReadCalls(turnReads) * BATCH_LIMITS.readChunkBytes;
// A segment that earned no credit is retried at half the size per accepted no-credit result (bounded by UNIT_LIMIT).
export const shrunkSegmentBytes = (turnReads, failures) => Math.max(1, Math.floor(maxSegmentBytes(turnReads) / 2 ** Math.max(0, failures)));

const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
// Same-HEAD evidence wins over uncertainty. OPEN is newly reported failure evidence.
// Conflicting affirmative evidence stays blocking; a new HEAD starts fresh via checked_head_sha.
const VERDICT_RANK = { UNCERTAIN: 0, FIXED: 1, OPEN: 2, STILL_OPEN: 3 };
const iso = (now) => new Date(now).toISOString();
const clamp = (value, max) => String(value ?? '').slice(0, max);

export function makeScope({ mergeBase, files, skipped = 0 }) {
  const sorted = [...new Set(files)].sort();
  return { merge_base_sha: mergeBase, files_sha256: createHash('sha256').update(sorted.join('\n')).digest('hex'), total_files: sorted.length, skipped_files: skipped };
}
export const sameScope = (a, b) => a.merge_base_sha === b.merge_base_sha && a.files_sha256 === b.files_sha256 && a.skipped_files === b.skipped_files && a.requirements_sha256 === b.requirements_sha256;

// Compatibility repair: an old capacity preflight (NO model call) incorrectly
// wrote stalled_attempts=STALL_LIMIT. Recognize only that historical STOPPED reason,
// not actual model stalls. Preserve the spent calls, completed rounds and findings.
const wasCapacityPreflightStop = (state) => state?.status === 'STOPPED'
  && /^\d+ file\(s\) still to review need at least \d+ model executions \(a batch is at most \d+ files or about \d+ KB of diff\), but only \d+ of \d+ remain for this pull request\. Split the pull request or review it manually\.$/.test(state.reason);

// ---------------------------------------------------------------- the "should a model run?" decision

// pr: { state, draft, head_sha }; read: readState() result; requestedHead: HEAD the queued event captured.
// mergeBase: the merge-base the diff would be taken against now. A review (or its progress) done against another
// merge-base covered a different diff, so the same HEAD is not reused (undefined = not looked up).
// -> { action, reason, state? }  actions: skip | wait_draft | stop_untrusted | wait_in_progress | reuse | hold | budget_stop | run
export function planRun({ pr, requestedHead, read, now = Date.now(), mergeBase, requirements }) {
  if (pr.state !== 'open') return { action: 'skip', reason: 'pull request is not open' };
  if (read.kind === 'conflict' || read.kind === 'invalid' || read.kind === 'legacy') return { action: 'stop_untrusted', reason: read.reason };
  if (pr.draft) return { action: 'wait_draft', reason: 'draft pull request: no review until it is marked ready' };
  if (requestedHead && requestedHead !== pr.head_sha) return { action: 'skip', reason: 'queued request is for an older HEAD; a newer event owns the current one' };
  let state = read.kind === 'ok' ? read.state : null;
  if (!state) return { action: 'run', reason: 'first review of this pull request', state: null };

  if (state.status === 'IN_PROGRESS' && !state.continuation_pending) {
    const startedAt = Date.parse(state.claimed_at);
    if (!Number.isFinite(startedAt) || now - startedAt < IN_PROGRESS_TIMEOUT_MS) return { action: 'wait_in_progress', reason: 'a review attempt is still running', state };
    state = interrupted(state, now); // the attempt stays spent; nothing is credited
  }
  if (state.head_sha === pr.head_sha && state.stalled_attempts >= STALL_LIMIT
      && (wasCapacityPreflightStop(state) || ['budget', 'capacity', 'round_limit', 'technical_failure'].includes(state.stop_code))) {
    state = { ...state, stalled_attempts: 0 }; // repair non-stall stops so valid work can resume
  }
  // Same HEAD, other merge-base: the diff is a different one. The round that concluded on the old diff is not a verdict on
  // this one: it is reopened (redone as the CURRENT phase).
  const rebased = mergeBase !== undefined && state.scope.merge_base_sha !== mergeBase;
  const requirementDrift = requirements !== undefined && state.scope.requirements_sha256 !== undefined && state.scope.requirements_sha256 !== requirements;
  const changedScope = rebased || requirementDrift;
  const scopeUpdate = { ...(rebased ? { rebase: mergeBase } : {}), ...(requirementDrift ? { requirements } : {}) };
  if (changedScope && state.completed_head_sha === pr.head_sha) state = reopened(state);
  if (state.completed_head_sha === pr.head_sha) return { action: 'reuse', reason: 'a complete review already exists for this HEAD', state };
  if (state.head_sha === pr.head_sha && !changedScope && state.stalled_attempts >= STALL_LIMIT && state.stop_code !== 'technical_failure') {
    return { action: 'hold', reason: 'repeated attempts on this HEAD made no progress; owner intervention or manual review is required', state };
  }
  return { action: 'run', reason: `review round ${state.completed_rounds + 1} for this HEAD`, state, ...scopeUpdate };
}

// ---------------------------------------------------------------- state transitions

// A concluded round whose diff has since changed (same HEAD, other merge-base) is reopened: its count goes back by one and
// it no longer names a concluding HEAD, so it can neither be reused nor be mistaken for progress on the current scope.
const reopened = ({ completed_baseline, ...state }) => ({ ...state, completed_rounds: state.completed_rounds - 1, completed_head_sha: null });

const baseFrom = (prev, budget = prev?.attempt_budget) => ({
  completed_rounds: prev?.completed_rounds ?? 0, completed_head_sha: prev?.completed_head_sha ?? null,
  attempts_used: prev?.attempts_used ?? 0,
  ...(budget === undefined ? {} : { attempt_budget: budget }),
  ...(prev?.completed_baseline ? { completed_baseline: prev.completed_baseline } : {}),
});

function interrupted(state, now) {
  const { claimed_at, ...rest } = state; // eslint-disable-line no-unused-vars
  return { ...rest, status: 'STOPPED', stop_code: 'technical_failure', reason: `Attempt ${state.attempts_used} was interrupted before it reported a result; it stays spent and nothing was credited.`, stalled_attempts: state.stalled_attempts + 1, updated_at: iso(now) };
}

// STOPPED without a model call (budget, rounds exhausted, scope too large...). Attempts are untouched.
export function stoppedState({ prev, repo, prNumber, head, scope, reason, now, stalled = false, stopCode, budget }) {
  const same = prev && prev.head_sha === head;
  const keep = same && scope && sameScope(scope, prev.scope);
  return {
    schema_version: SCHEMA_VERSION, repo, pr_number: Number(prNumber), head_sha: head, status: 'STOPPED', reason: clamp(reason, 800), ...(stopCode ? { stop_code: stopCode } : {}),
    ...baseFrom(prev, budget), stalled_attempts: stalled ? STALL_LIMIT : (same ? prev.stalled_attempts : 0),
    scope: scope ?? prev.scope,
    reviewed_files: keep ? [...(prev.reviewed_files ?? [])] : [],
    ...(keep && prev.coverage_bitset !== undefined ? { coverage_bitset: prev.coverage_bitset } : {}),
    ...(keep && prev.partial_spans ? { partial_spans: prev.partial_spans } : {}),
    ...(keep && prev.unit_failures ? { unit_failures: prev.unit_failures } : {}),
    findings: (prev?.findings ?? []).map((f) => ({ ...f })), updated_at: iso(now),
  };
}

// The attempt is recorded HERE, before the model is called. `spend: false` is the no-model path (empty scope).
export function claimAttempt({ prev, repo, prNumber, head, scope, now, spend = true, budget }) {
  const keep = Boolean(prev) && prev.head_sha === head && sameScope(prev.scope, scope);
  // Legacy state without a requirements digest cannot supply coverage, but upgrading it must not forgive actual stalls.
  const keepStall = keep || (prev?.head_sha === head && prev.scope.requirements_sha256 === undefined && prev.scope.merge_base_sha === scope.merge_base_sha && prev.scope.files_sha256 === scope.files_sha256);
  const attempts = (prev?.attempts_used ?? 0) + (spend ? 1 : 0);
  const state = {
    schema_version: SCHEMA_VERSION, repo, pr_number: Number(prNumber), head_sha: head, status: 'IN_PROGRESS', reason: '',
    ...baseFrom(prev, budget), attempts_used: attempts, stalled_attempts: keepStall ? prev.stalled_attempts : 0,
    scope,
    reviewed_files: keep ? [...(prev.reviewed_files ?? [])] : [],
    ...(keep && prev.coverage_bitset !== undefined ? { coverage_bitset: prev.coverage_bitset } : {}),
    ...(keep && prev.partial_spans ? { partial_spans: JSON.parse(JSON.stringify(prev.partial_spans)) } : {}),
    ...(keep && prev.unit_failures ? { unit_failures: { ...prev.unit_failures } } : {}),
    // Blocking findings need fresh evidence on a new HEAD/scope. Preserve historical P3s as suggestions,
    // not a verification assignment; their checked HEAD remains honest.
    findings: (prev?.findings ?? []).map((f) => (f.severity === 'P3' ? { ...f, ...(!keep && f.checked_head_sha === head ? { checked_head_sha: null } : {}) } : f.checked_head_sha === head && keep ? { ...f } : { ...f, verification: 'OPEN', ...(f.checked_head_sha === head ? { checked_head_sha: null } : {}) })),
    updated_at: iso(now), claimed_at: iso(now),
  };
  state.reason = `Review round ${state.completed_rounds + 1} in progress: attempt ${attempts}, ${reviewedCount(state)}/${scope.total_files} file(s) reviewed.`;
  return state;
}

// Yield only after a completed attempt and real progress. The single comment is the checkpoint; no new attempt is claimed.
export function pauseRun(state, reason, now) {
  return { ...state, status: 'IN_PROGRESS', continuation_pending: true, reason: clamp(reason, 800), updated_at: iso(now), claimed_at: iso(now) };
}

// A pending checkpoint is not a running model lease. An exact dispatch may consume it once; a stale/duplicate dispatch cannot.
export function matchesContinuation(state, head, attempt) {
  return state?.status === 'IN_PROGRESS' && state.continuation_pending === true
    && state.head_sha === head && /^[1-9]\d*$/.test(String(attempt)) && state.attempts_used === Number(attempt);
}

// Terminal for this automatic execution, not an assertion that the code is defective. Preserve coverage and spend.
export function stopRun(state, reason, now, stopCode) {
  const { claimed_at, continuation_pending, stop_code, ...rest } = state; // eslint-disable-line no-unused-vars
  return { ...rest, status: 'STOPPED', reason: clamp(reason, 800), ...(stopCode ? { stop_code: stopCode } : {}), updated_at: iso(now) };
}

// An attempt that produced nothing usable (provider failure, bad output, crash): spent, nothing credited.
export function failAttempt(state, now) {
  return { ...state, stalled_attempts: state.stalled_attempts + 1, updated_at: iso(now), claimed_at: iso(now) };
}

// A result for a HEAD that is no longer current is never credited: only the spent attempt remains.
export function discardAttempt(state, newHead, now) {
  return stopRun({ ...state, stalled_attempts: state.stalled_attempts + 1 }, `HEAD moved to ${String(newHead ?? 'unknown').slice(0, 12)} during the attempt; its result was discarded and the attempt stays spent.`, now, 'scope_changed');
}

export function getCoveredFiles(state, scopeFiles) {
  if (typeof state?.coverage_bitset === 'string' && Array.isArray(scopeFiles)) {
    const sorted = [...scopeFiles].sort();
    const decoded = decodeBitset(state.coverage_bitset, sorted.length);
    if (decoded) return new Set([...decoded].map((i) => sorted[i]));
  }
  return new Set(state?.reviewed_files ?? []);
}

export function isCovered(state, scopeFiles) {
  const reviewed = getCoveredFiles(state, scopeFiles);
  return scopeFiles.every((file) => reviewed.has(file));
}

export const UNIT_LIMIT = 3; // accepted results without new credit before one file is parked

export function mergeSpans(spans) {
  if (!spans?.length) return [];
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [from, to] = sorted[i];
    const last = merged[merged.length - 1];
    if (from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

const countSpanLines = (spans) => mergeSpans(spans).reduce((sum, [a, b]) => sum + (b - a + 1), 0);

// Deterministic line-range segmentation for oversized per-file diff blocks. Sizes are DELIVERY bytes (text plus line-number
// prefixes), so a segment always fits the number of Reads it was budgeted for. A segment holds at least one whole line.
function chunkLines(chunk) {
  const lines = String(chunk.text ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, i) => Buffer.byteLength(`${chunk.startLine + i}: ${line}\n`, 'utf8'));
}

// A Read also holds at most MAX_READ_LINES lines (the Gateway limit), whatever their size.
const MAX_READ_LINES = 2000;
// Reads a sequence of lines really takes through the Gateway: a Read holds whole lines up to readChunkBytes, a line that does
// not fit starts the next Read (wasted room), and a line larger than one Read is continued by column over several. Greedy,
// like the Gateway; the total byte count alone underestimates this (7 lines of 20 KB need 7 Reads, not 5).
export class ReadPacker {
  constructor(cap = BATCH_LIMITS.readChunkBytes, maxLines = MAX_READ_LINES) { this.cap = cap; this.maxLines = maxLines; this.reads = 0; this.used = 0; this.lines = 0; }
  // Reads needed if `size` more bytes (one line) were appended, without changing state.
  with(size) { const p = new ReadPacker(this.cap, this.maxLines); p.reads = this.reads; p.used = this.used; p.lines = this.lines; p.add(size); return p.reads; }
  add(size) {
    if (this.reads === 0) this.reads = 1;
    if (size <= this.cap) {
      if (this.used + size > this.cap || this.lines + 1 > this.maxLines) { this.reads += 1; this.used = size; this.lines = 1; } else { this.used += size; this.lines += 1; }
    } else {
      if (this.used > 0) this.reads += 1;
      this.lines = 1;
      const extra = Math.ceil(size / this.cap) - 1;
      this.reads += extra;
      this.used = size - extra * this.cap;
    }
  }
}

// Reads a whole diff block takes, measured line by line. Falls back to the byte estimate when the block has no text.
export function readCallsForChunk(chunk) {
  if (typeof chunk?.text !== 'string') return readCallsFor(deliveryBytes(chunk));
  const packer = new ReadPacker();
  for (const size of chunkLines(chunk)) packer.add(size);
  return Math.max(packer.reads, readCallsFor(deliveryBytes(chunk)));
}

export function planFileSegments(chunk, maxSegmentBytes, maxReads = Infinity) {
  const sizes = chunkLines(chunk);
  let packer = new ReadPacker();
  const segments = [];
  let segStart = chunk.startLine;
  let segBytes = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    const lineNo = chunk.startLine + i;
    if (segBytes > 0 && (segBytes + sizes[i] > maxSegmentBytes || packer.with(sizes[i]) > maxReads)) {
      segments.push({ from: segStart, to: lineNo - 1, bytes: segBytes });
      segStart = lineNo;
      segBytes = 0;
      packer = new ReadPacker();
    }
    segBytes += sizes[i];
    packer.add(sizes[i]);
  }
  if (segBytes > 0 || segments.length === 0) segments.push({ from: segStart, to: chunk.endLine, bytes: segBytes });
  return segments;
}

// The next segment starts at the first line not yet credited and extends up to maxSegmentBytes, never into a span that is
// already credited. Boundaries are derived from the saved spans, not from a fixed grid, so state written with a different
// (older, larger or smaller) segment size still resumes without losing or repeating credited lines.
export function nextUncoveredSegment(chunk, coveredSpans, maxSegmentBytes, maxReads = Infinity) {
  const covered = mergeSpans(coveredSpans ?? []);
  const sizes = chunkLines(chunk);
  let from = null;
  for (let line = chunk.startLine; line <= chunk.endLine; line += 1) {
    if (!covered.some(([a, b]) => a <= line && line <= b)) { from = line; break; }
  }
  if (from === null) return null;
  const stop = covered.find(([a]) => a > from)?.[0] ?? chunk.endLine + 1;
  let to = from;
  let bytes = 0;
  const packer = new ReadPacker();
  for (let line = from; line < stop; line += 1) {
    const size = sizes[line - chunk.startLine] ?? 0;
    if (bytes > 0 && (bytes + size > maxSegmentBytes || packer.with(size) > maxReads)) break;
    bytes += size;
    packer.add(size);
    to = line;
  }
  return { from, to, bytes };
}

// ---------------------------------------------------------------- one model result -> state

export function parseBatchOutput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'model output is not an object' };
  // No prior verdict submitted means no change to any historical finding, never FIXED.
  const priorFindings = Object.hasOwn(raw, 'prior_findings') ? raw.prior_findings : [];
  if (!Array.isArray(raw.findings) || !Array.isArray(priorFindings)) return { ok: false, error: 'model output lacks findings or has invalid prior_findings' };
  const c = raw.coverage;
  if (!c || typeof c.complete !== 'boolean' || !Array.isArray(c.reviewedPaths) || !Array.isArray(c.unreviewedPaths)) return { ok: false, error: 'model output has no usable coverage report' };
  const findings = [];
  for (const f of raw.findings) {
    if (!f || !SEVERITIES.includes(f.severity) || typeof f.path !== 'string' || !f.path || typeof f.title !== 'string' || !f.title.trim()) return { ok: false, error: 'model output contains a malformed finding' };
    if (f.severity !== 'P3' && (typeof f.failure_path !== 'string' || !f.failure_path.trim())) return { ok: false, error: 'model output has a P0-P2 finding without a failure_path' };
    findings.push({ severity: f.severity, title: clamp(f.title.trim(), 200), path: clamp(f.path, 1000), failure_path: clamp(typeof f.failure_path === 'string' ? f.failure_path.trim() : '', 600) });
  }
  const verdicts = new Map();
  for (const p of priorFindings) {
    if (!p || typeof p.id !== 'string' || !['FIXED', 'STILL_OPEN', 'UNCERTAIN'].includes(p.verification)) return { ok: false, error: 'model output contains a malformed prior finding verdict' };
    // A definitive verdict needs evidence; a bare claim is only uncertainty, not contrary evidence.
    const verification = p.verification !== 'UNCERTAIN' && !String(p.evidence ?? '').trim() ? 'UNCERTAIN' : p.verification;
    const old = verdicts.get(p.id);
    if (!old || VERDICT_RANK[verification] > VERDICT_RANK[old]) verdicts.set(p.id, verification);
  }
  return {
    ok: true,
    value: {
      findings, verdicts,
      coverage: { complete: c.complete, reviewed: new Set(c.reviewedPaths.map(String)), unreviewed: new Set(c.unreviewedPaths.map(String)) },
    },
  };
}

const sameIssue = (a, b) => a.path === b.path && a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
const nextId = (findings) => `F${String(findings.reduce((max, f) => Math.max(max, Number(f.id.slice(1)) || 0), 0) + 1).padStart(3, '0')}`;

// ---------------------------------------------------------------- read evidence

// reads: Map<key, { total, spans: [[from, to], ...] }> built by the executor from the gateway's own Read log: the lines a
// Read really delivered whole. A need is { key, from, to }: `to: null` means "to the end of that file".
export function spansCover(spans, from, to) {
  let next = from;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (a > next) break;
    next = Math.max(next, b + 1);
    if (next > to) return true;
  }
  return next > to;
}
export function readCovers(reads, need) {
  const entry = reads.get(need.key);
  if (!entry) return false;
  return spansCover(entry.spans, need.from, need.to ?? entry.total);
}

// Files the program credits for one batch. The model's report is checked against the assignment and the tool log:
// a path outside the batch counts for nothing, a path the model itself marks unreviewed is never credited, a model
// that says it is incomplete without naming what is missing gets no credit at all. For a diff too large for the
// batch prompt, the gateway must confirm that the COMPLETE per-file diff block (not the HEAD source) was delivered
// through bounded Read calls. This applies equally to added, modified, renamed and deleted paths.
// needsRead: Map<file, need>.
export function creditedFiles({ assigned, coverage, needsRead = new Map(), reads = new Map() }) {
  if (!coverage.complete && coverage.unreviewed.size === 0) return [];
  const assignedSet = new Set(assigned);
  return [...coverage.reviewed].filter((p) => assignedSet.has(p) && !coverage.unreviewed.has(p) && (!needsRead.has(p) || readCovers(reads, needsRead.get(p)))).sort();
}

// Folds one valid batch result into the state. Findings are only ever added or escalated; nothing a batch omits is
// removed or downgraded. -> { state, credited, overflow, progress }
export function applyBatch({ state, assigned, output, needsRead, reads, now, scopeFiles = null, segment = null }) {
  const head = state.head_sha;
  const findings = state.findings.map((f) => ({ ...f }));
  for (const f of findings) {
    const verdict = output.verdicts.get(f.id);
    if (!verdict || f.severity === 'P3') continue; // P3 is never assigned for historical verification
    f.verification = f.checked_head_sha === head ? (VERDICT_RANK[verdict] > VERDICT_RANK[f.verification] ? verdict : f.verification) : verdict;
    f.checked_head_sha = head;
  }
  let overflow = false;
  for (const reported of output.findings) {
    const index = findings.findIndex((f) => sameIssue(f, reported));
    if (index >= 0) {
      const existing = findings[index];
      if (reported.severity === 'P3') continue; // an old or new P3 never hides or replaces anything
      const severity = existing.severity !== 'P3' && SEVERITY_RANK[existing.severity] < SEVERITY_RANK[reported.severity] ? existing.severity : reported.severity;
      const pending = existing.checked_head_sha !== head;
      const verification = existing.verification === 'FIXED' || existing.verification === 'UNCERTAIN' || (pending && existing.severity !== 'P3') ? 'STILL_OPEN' : (existing.severity === 'P3' ? 'OPEN' : existing.verification);
      findings[index] = { ...existing, severity, verification, failure_path: reported.failure_path || existing.failure_path, checked_head_sha: head };
      continue;
    }
    const entry = { id: nextId(findings), severity: reported.severity, title: reported.title, path: reported.path, failure_path: reported.failure_path, verification: 'OPEN', checked_head_sha: head };
    if (findings.length >= MAX_FINDINGS) {
      const p3 = findings.findIndex((f) => f.severity === 'P3');
      if (p3 >= 0 && reported.severity !== 'P3') findings.splice(p3, 1); // suggestions make room for blockers, never the reverse
      else { if (reported.severity !== 'P3') overflow = true; continue; }
    }
    findings.push(entry);
  }
  const credited = creditedFiles({ assigned, coverage: output.coverage, needsRead, reads });
  const prevCovered = getCoveredFiles(state, scopeFiles);
  const nextCovered = new Set(prevCovered);
  const sortedScope = Array.isArray(scopeFiles) ? [...scopeFiles].sort() : null;
  const partialSpans = state.partial_spans ? JSON.parse(JSON.stringify(state.partial_spans)) : {};
  let segmentAdvanced = false;

  if (segment && credited.includes(segment.file)) {
    const idx = sortedScope ? String(sortedScope.indexOf(segment.file)) : '0';
    const beforeSpans = partialSpans[idx] ?? [];
    const afterSpans = mergeSpans([...beforeSpans, [segment.from, segment.to]]);
    if (countSpanLines(afterSpans) > countSpanLines(beforeSpans)) segmentAdvanced = true;
    if (spansCover(afterSpans, segment.totalFrom, segment.totalTo)) {
      delete partialSpans[idx];
      nextCovered.add(segment.file);
    } else {
      partialSpans[idx] = afterSpans;
    }
  } else {
    for (const file of credited) nextCovered.add(file);
  }

  // Resolving a pending blocker on this HEAD is useful even without additional coverage. Only a first,
  // evidence-backed definitive verification counts; repeated verdicts, contradictions and P3 do not.
  const verifiedBlocker = state.findings.some((before) => {
    if (!isBlocking(before) || (before.checked_head_sha === head && before.verification !== 'UNCERTAIN')) return false;
    const verdict = output.verdicts.get(before.id);
    const after = findings.find((f) => f.id === before.id);
    return ['FIXED', 'STILL_OPEN'].includes(verdict) && after?.checked_head_sha === head && after.verification === verdict;
  });
  const fileAdvanced = [...nextCovered].some((p) => !prevCovered.has(p));
  const progress = fileAdvanced || segmentAdvanced || verifiedBlocker;
  // Work-unit circuit breaker: a file that gets no new credit in UNIT_LIMIT accepted results is parked, so it cannot block the rest.
  const unitFailures = { ...(state.unit_failures ?? {}) };
  let newlyBlocked = false;
  let schedulingProgress = false;
  if (sortedScope) {
    for (const file of assigned) {
      const idx = String(sortedScope.indexOf(file));
      if (idx === '-1') continue;
      const advanced = (nextCovered.has(file) && !prevCovered.has(file)) || (segment?.file === file && segmentAdvanced);
      if (advanced) { delete unitFailures[idx]; continue; }
      const prevFailures = unitFailures[idx] ?? 0;
      unitFailures[idx] = prevFailures + 1;
      if (prevFailures < UNIT_LIMIT) schedulingProgress = true;
      if (unitFailures[idx] === UNIT_LIMIT) newlyBlocked = true;
    }
  }
  const useBitset = sortedScope && sortedScope.length > BITSET_THRESHOLD;
  const next = {
    ...state,
    findings,
    reviewed_files: useBitset ? [] : [...nextCovered].sort(),
    // Review progress or parking resets stall count; bounded scheduling progress toward UNIT_LIMIT
    // neither resets prior stalls nor counts as a true stall.
    stalled_attempts: progress || newlyBlocked ? 0 : (schedulingProgress ? state.stalled_attempts : state.stalled_attempts + 1),
    updated_at: iso(now),
    claimed_at: iso(now),
  };
  if (Object.keys(unitFailures).length > 0) next.unit_failures = unitFailures;
  else delete next.unit_failures;
  if (useBitset) {
    const indices = [...nextCovered].map((p) => sortedScope.indexOf(p)).filter((i) => i >= 0);
    next.coverage_bitset = encodeBitset(indices, sortedScope.length);
  } else {
    delete next.coverage_bitset;
  }
  if (Object.keys(partialSpans).length > 0) next.partial_spans = partialSpans;
  else delete next.partial_spans;

  next.reason = `Review round ${state.completed_rounds + 1} in progress: attempt ${state.attempts_used}, ${nextCovered.size}/${state.scope.total_files} file(s) reviewed.`;
  return { state: next, credited, overflow, progress, schedulingProgress };
}

export function overflowState(state, now) {
  return { ...stopRun(state, `More blocking findings than the ${MAX_FINDINGS} the review state can record; fix the listed ones and push for a new review.`, now, 'findings_overflow'), stalled_attempts: STALL_LIMIT };
}

// Coverage is complete: turn the accumulated progress into this round's conclusion, counted in the SAME state.
export function concludeRound(state, now, revision = null) {
  const head = state.head_sha;
  const covered = reviewedCount(state);
  const hasPartial = state.partial_spans && Object.keys(state.partial_spans).length > 0;
  if (state.scope.requirements_sha256 && !revision && (covered !== state.scope.total_files || hasPartial)) throw new Error('cannot conclude without full current coverage or validated revision proof');
  if (revision && (!state.scope.requirements_sha256 || !state.completed_baseline || revision.revision_from_sha !== state.completed_baseline.head_sha)) throw new Error('invalid revision proof');
  // An earlier blocker nobody verified on this HEAD is not fixed: omission is UNCERTAIN.
  const findings = state.findings.map((f) => (f.severity !== 'P3' && f.verification !== 'FIXED' && f.checked_head_sha !== head
    ? { ...f, verification: 'UNCERTAIN', checked_head_sha: head } : { ...f }));
  const round = state.completed_rounds + 1;
  const blocking = findings.filter(isBlocking);
  const { claimed_at, continuation_pending, stop_code, coverage_bitset, partial_spans, unit_failures, ...rest } = state; // eslint-disable-line no-unused-vars
  const next = { ...rest, findings, completed_rounds: round, completed_head_sha: head, reviewed_files: [], stalled_attempts: 0, updated_at: iso(now) };
  if (state.scope.requirements_sha256) next.completed_baseline = { ...state.scope, head_sha: head, review_kind: revision ? 'revision' : 'full', ...(revision ?? {}) };
  const coverage = revision ? `revision reviewed ${revision.reviewed_paths.length} of ${state.scope.total_files} files directly; prior coverage retained after impact verification` : `all ${state.scope.total_files} reviewable file(s) were covered`;
  const skipped = state.scope.skipped_files ? ` ${state.scope.skipped_files} file(s) were outside the review scope (ignore rules or binary content).` : '';
  if (!blocking.length) {
    next.status = 'READY';
    next.reason = `Round ${round} complete: ${coverage} and there is no unresolved P0-P2 finding (P3 items are suggestions).${skipped}`;
  } else {
    next.status = 'CHANGES_REQUESTED';
    next.reason = `Round ${round} complete: ${blocking.length} blocking finding(s) (P0-P2). Fix them together, run local checks, then push once for review round ${round + 1}.${skipped}`;
  }
  return next;
}

// ---------------------------------------------------------------- batch planning

// Plan the entire remaining assignment, not just the next prefix. Source files retain priority;
// later files may fill unused space. Compare the previous ordered-prefix packing with first-fit
// and keep the former on ties. This is a feasible bounded plan, NOT a mathematical lower bound.
// The executor and its capacity estimate consume the same deterministic planner.
export function planBatches({ remaining, bytesOf, readsOf = () => 0, maxReads = Infinity, limits = BATCH_LIMITS, shrink = 0 }) {
  const maxFiles = Math.max(1, Math.floor(limits.maxFiles / 2 ** shrink));
  const targetBytes = Math.max(1, Math.floor(limits.targetBytes / 2 ** shrink));
  const readBudget = Math.max(1, Math.floor(maxReads / 2 ** shrink));
  const ordered = [...new Set(remaining)].sort((a, b) => filePriority(b) - filePriority(a) || (a < b ? -1 : 1));
  const entries = ordered.map(file => ({
    file, size: Math.min(bytesOf(file), limits.targetBytes), reads: readsOf(file),
    // An oversized file needs its full diff Read and runs alone, even after shrink.
    solo: bytesOf(file) > limits.targetBytes,
  }));
  function pack(firstFit) {
    const bins = [];
    for (const entry of entries) {
      const fits = bin => !bin.solo && !entry.solo && bin.files.length < maxFiles
        && bin.bytes + entry.size <= targetBytes && bin.reads + entry.reads <= readBudget;
      let bin = firstFit ? bins.find(fits) : bins.at(-1);
      if (!bin || !fits(bin)) {
        bin = { files: [], bytes: 0, reads: 0, solo: entry.solo };
        bins.push(bin);
      }
      // A single file may exceed the shrink target. The executor already rejects any
      // file that cannot fit the normal Read budget; never omit or split such a file here.
      bin.files.push(entry.file);
      bin.bytes += entry.size;
      bin.reads += entry.reads;
    }
    return bins.map(bin => bin.files);
  }
  const orderedPlan = pack(false), compactPlan = pack(true);
  return compactPlan.length < orderedPlan.length ? compactPlan : orderedPlan;
}

export function nextBatch(options) {
  return planBatches(options)[0] ?? [];
}

export function countBatches({ files, ...options }) {
  return planBatches({ remaining: files, ...options }).length;
}

// ---------------------------------------------------------------- one-time migration of the retired v1 document

// -> { ok: true, state } | { ok: false, reason }. Only what v1 actually recorded is converted; nothing is guessed.
export function convertV1(v1, { repo, prNumber, scope, now }) {
  if (v1?.schema_version !== 1 || v1.mode !== 'delivery-v1') return { ok: false, reason: 'not a schema_version 1 delivery state' };
  if (v1.repo?.toLowerCase() !== repo.toLowerCase() || v1.pr_number !== Number(prNumber)) return { ok: false, reason: 'state belongs to another repository or pull request' };
  const used = v1.review_runs_used;
  if (!Number.isInteger(used) || used < 0 || used > 2 || !Array.isArray(v1.findings)) return { ok: false, reason: 'v1 state is malformed' };
  if (v1.status === 'IN_PROGRESS' && Date.now() - Date.parse(v1.claimed_at ?? v1.updated_at ?? '') < IN_PROGRESS_TIMEOUT_MS) return { ok: false, reason: 'a v1 run may still be writing; migrate after it ends' };
  const complete = v1.coverage_complete === true && v1.status !== 'IN_PROGRESS';
  if (!complete && used === 2) return { ok: false, reason: 'v1 run 2 did not complete and run 1 is not recorded; the earlier completed rounds cannot be determined' };
  const rounds = complete ? used : 0;
  const head = v1.reviewed_head_sha;
  const findings = v1.findings.map((f) => ({
    id: f.id, severity: f.severity, title: String(f.title ?? f.failure_path ?? f.id).slice(0, 200), path: f.path, failure_path: f.failure_path ?? '',
    verification: f.verification, checked_head_sha: head,
  }));
  const state = {
    schema_version: SCHEMA_VERSION, repo: v1.repo, pr_number: v1.pr_number, head_sha: head,
    status: v1.status === 'IN_PROGRESS' ? 'STOPPED' : v1.status,
    reason: `Migrated from schema_version 1 (${used} model run(s) were already used; ${complete ? `${rounds} complete round(s)` : 'no complete round'}). Previous result: ${clamp(v1.reason, 400)}`,
    completed_rounds: rounds, completed_head_sha: rounds ? head : null, attempts_used: used, stalled_attempts: 0,
    scope, reviewed_files: [], findings, updated_at: iso(now),
  };
  return { ok: true, state };
}
