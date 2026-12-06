import { FIELD_LIMITS, MAX_FINDINGS, MAX_P3_ENTRIES, SEVERITIES, isBlockingV3 } from './review-lite-contract.mjs';

export const LITE_RESULT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['findings', 'prior_findings', 'complete'],
  properties: {
    summary: { type: 'string' }, complete: { type: 'boolean' }, not_examined: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['severity', 'title', 'path', 'failure_path'],
        properties: { severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] }, title: { type: 'string' }, path: { type: 'string' }, failure_path: { type: 'string' } },
      },
    },
    prior_findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'verification', 'note'],
        properties: { id: { type: 'string' }, verification: { type: 'string', enum: ['FIXED', 'STILL_OPEN', 'REFUTED', 'UNVERIFIED'] }, note: { type: 'string' } },
      },
    },
  },
};

const TRUNC_SUFFIX = '... [truncated]';
function truncateMarked(str, max) {
  if (typeof str !== 'string' || str.length <= max) return { value: str, changed: false };
  const cut = Math.max(0, max - TRUNC_SUFFIX.length);
  return { value: `${str.slice(0, cut)}${TRUNC_SUFFIX}`, changed: true };
}

const isScalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function stripUnknownScalars(obj, allowedKeys) {
  let dropped = false;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (allowedKeys.has(k)) {
      out[k] = v;
    } else if (isScalar(v)) {
      dropped = true;
    } else {
      return { fatalUnknownContainer: k };
    }
  }
  return { out, dropped };
}

const ROOT_KEYS = new Set(['summary', 'complete', 'not_examined', 'findings', 'prior_findings']);
const FINDING_KEYS = new Set(['severity', 'title', 'path', 'failure_path']);
const PRIOR_KEYS = new Set(['id', 'verification', 'note']);

// Normalizes descriptive length and drops unknown scalar fields.
// Rejects unknown object/array containers or wrong-type claim containers immediately (no repair).
export function normalizeLiteOutput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { fatalNoRepair: 'output is not a JSON object' };
  if ('findings' in raw && !Array.isArray(raw.findings)) return { fatalNoRepair: 'findings must be an array' };
  if ('prior_findings' in raw && !Array.isArray(raw.prior_findings)) return { fatalNoRepair: 'prior_findings must be an array' };
  if ('not_examined' in raw && !Array.isArray(raw.not_examined)) return { fatalNoRepair: 'not_examined must be an array' };

  const rootStripped = stripUnknownScalars(raw, ROOT_KEYS);
  if (rootStripped.fatalUnknownContainer) return { fatalNoRepair: `unknown container field: ${rootStripped.fatalUnknownContainer}` };

  let normalized = rootStripped.dropped;
  const out = { ...rootStripped.out };
  if (typeof out.summary === 'string') {
    const t = truncateMarked(out.summary, 500);
    out.summary = t.value;
    normalized ||= t.changed;
  }
  if (Array.isArray(out.not_examined)) {
    out.not_examined = out.not_examined.map((p) => (typeof p === 'string' ? p.replace(/[\r\n\t]+/g, ' ').slice(0, FIELD_LIMITS.path) : p));
  }
  if (Array.isArray(out.findings)) {
    const next = [];
    for (const f of out.findings) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) { next.push(f); continue; }
      const s = stripUnknownScalars(f, FINDING_KEYS);
      if (s.fatalUnknownContainer) return { fatalNoRepair: `unknown finding container: ${s.fatalUnknownContainer}` };
      normalized ||= s.dropped;
      const item = { ...s.out };
      if (typeof item.title === 'string') { const t = truncateMarked(item.title, FIELD_LIMITS.title); item.title = t.value; normalized ||= t.changed; }
      if (typeof item.failure_path === 'string') { const t = truncateMarked(item.failure_path, FIELD_LIMITS.failure_path); item.failure_path = t.value; normalized ||= t.changed; }
      next.push(item);
    }
    out.findings = next;
  }
  if (Array.isArray(out.prior_findings)) {
    const next = [];
    for (const p of out.prior_findings) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) { next.push(p); continue; }
      const s = stripUnknownScalars(p, PRIOR_KEYS);
      if (s.fatalUnknownContainer) return { fatalNoRepair: `unknown prior_findings container: ${s.fatalUnknownContainer}` };
      normalized ||= s.dropped;
      const item = { ...s.out };
      if (typeof item.note === 'string') { const t = truncateMarked(item.note, FIELD_LIMITS.note); item.note = t.value; normalized ||= t.changed; }
      next.push(item);
    }
    out.prior_findings = next;
  }
  return { value: out, normalized };
}

export function isValidFindingItem(f) {
  return Boolean(
    f && typeof f === 'object'
    && SEVERITIES.includes(f.severity)
    && typeof f.title === 'string' && f.title.trim() && f.title.length <= FIELD_LIMITS.title
    && typeof f.path === 'string' && f.path.trim() && f.path.length <= FIELD_LIMITS.path
    && typeof f.failure_path === 'string' && f.failure_path.trim() && f.failure_path.length <= FIELD_LIMITS.failure_path,
  );
}

export function isValidPriorItem(p) {
  const validVerif = ['FIXED', 'STILL_OPEN', 'REFUTED', 'UNVERIFIED'].includes(p?.verification);
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id || !validVerif || typeof p.note !== 'string' || p.note.length > FIELD_LIMITS.note) return false;
  if (['FIXED', 'REFUTED'].includes(p.verification) && !p.note.trim()) return false;
  return true;
}

export function validateLitePayload(value, { assignedPaths = [], assignedBlockerIds = [] } = {}) {
  if (!value || typeof value !== 'object') return 'payload must be an object';
  if (typeof value.complete !== 'boolean') return 'complete must be a boolean';
  if (!Array.isArray(value.findings)) return 'findings must be an array';
  if (!Array.isArray(value.prior_findings)) return 'prior_findings must be an array';
  for (const f of value.findings) if (!isValidFindingItem(f)) return 'invalid finding entry';
  for (const p of value.prior_findings) if (!isValidPriorItem(p)) return 'invalid prior_findings entry';

  const seenPrior = new Set(value.prior_findings.map((p) => p.id));
  for (const id of assignedBlockerIds) {
    if (!seenPrior.has(id)) return `missing verdict for assigned blocker ${id}`;
  }
  if (!value.complete) {
    const assignedSet = new Set(assignedPaths);
    const notExamined = Array.isArray(value.not_examined) ? value.not_examined.filter((p) => typeof p === 'string' && assignedSet.has(p)) : [];
    if (notExamined.length === 0) return 'complete:false requires non-empty not_examined from assigned paths';
    if (assignedPaths.length > 0 && assignedPaths.every((p) => notExamined.includes(p))) {
      return 'all_not_examined';
    }
  }
  return null;
}

export function checkRepairFloor(first, repaired) {
  if (!first || !repaired) return false;
  if (first.complete === false && repaired.complete !== false) return false;
  const repFindings = new Set((repaired.findings ?? []).map((f) => `${f.severity}|${f.path}|${f.title}|${f.failure_path}`));
  for (const f of first.findings ?? []) {
    if (isValidFindingItem(f) && !repFindings.has(`${f.severity}|${f.path}|${f.title}|${f.failure_path}`)) return false;
  }
  const repPrior = new Map((repaired.prior_findings ?? []).map((p) => [p.id, p.verification]));
  for (const p of first.prior_findings ?? []) {
    if (isValidPriorItem(p) && repPrior.get(p.id) !== p.verification) return false;
  }
  return true;
}

export function salvageItems(raw) {
  if (!raw || typeof raw !== 'object') return { findings: [], stillOpenIds: [] };
  const norm = normalizeLiteOutput(raw);
  const src = norm.value ?? raw;
  const findings = Array.isArray(src.findings) ? src.findings.filter(isValidFindingItem) : [];
  const stillOpenIds = Array.isArray(src.prior_findings)
    ? src.prior_findings.filter((p) => isValidPriorItem(p) && p.verification === 'STILL_OPEN').map((p) => p.id)
    : [];
  return { findings, stillOpenIds };
}

export function evaluateExecution({ outcome, assignedPaths, assignedBlockerIds }) {
  const meta = outcome?.meta ?? {};
  const hardFailure = !outcome?.ok || outcome?.errorKind !== 'none' || meta.exploration_stop_reason === 'wall_time' || meta.truncation_recovery;
  if (hardFailure) {
    return {
      usable: false, partial: false, notExamined: [],
      salvage: salvageItems(outcome?.structured),
      reason: outcome?.error ?? meta.exploration_stop_reason ?? outcome?.errorKind ?? 'execution_failed',
      normalized: false,
    };
  }
  const norm = normalizeLiteOutput(outcome.structured);
  if (norm.fatalNoRepair) {
    return { usable: false, partial: false, notExamined: [], salvage: salvageItems(outcome.structured), reason: norm.fatalNoRepair, noRepair: true, normalized: false };
  }
  const valErr = validateLitePayload(norm.value, { assignedPaths, assignedBlockerIds });
  if (valErr) {
    return {
      usable: false, partial: false, notExamined: [],
      salvage: salvageItems(norm.value),
      reason: valErr,
      needsRepair: valErr !== 'all_not_examined',
      normalized: norm.normalized,
      normalizedFirst: norm.value,
    };
  }
  const notExamined = norm.value.complete ? [] : [...new Set(norm.value.not_examined.filter((p) => assignedPaths.includes(p)))].slice(0, 10);
  return { usable: true, partial: !norm.value.complete, notExamined, structured: norm.value, normalized: norm.normalized };
}

export function evaluateRepairedExecution({ repairedOutcome, firstOutput, assignedPaths, assignedBlockerIds }) {
  if (!repairedOutcome?.ok || repairedOutcome?.errorKind !== 'none') return { usable: false };
  const norm = normalizeLiteOutput(repairedOutcome.structured);
  if (norm.fatalNoRepair) return { usable: false };
  const valErr = validateLitePayload(norm.value, { assignedPaths, assignedBlockerIds });
  if (valErr || !checkRepairFloor(firstOutput, norm.value)) return { usable: false };
  const notExamined = norm.value.complete ? [] : [...new Set(norm.value.not_examined.filter((p) => assignedPaths.includes(p)))].slice(0, 10);
  return { usable: true, partial: !norm.value.complete, notExamined, structured: norm.value, normalized: norm.normalized };
}

// Merges prior findings, per-blocker claims across batches/attempts (F002), and new findings.
export function mergeLiteFindings({ priorFindings = [], blockerClaims = new Map(), newFindings = [], headSha, assignedBlockerIds = new Set(), unverifiedBlockerIds = new Set(), applyResolutions = true }) {
  const result = [];
  for (const prev of priorFindings) {
    if (prev.severity === 'P3') continue; // P3 belongs only to the run that reported it
    if (!isBlockingV3(prev)) {
      result.push({ ...prev });
      continue;
    }
    const claims = blockerClaims.get(prev.id);
    if (!applyResolutions) {
      // IN_PROGRESS / STOPPED never persists FIXED/REFUTED; keep prior verdict (or STILL_OPEN if claimed).
      if (claims?.usableStillOpen || claims?.unusableStillOpen) {
        result.push({ ...prev, verification: 'STILL_OPEN', checked_head_sha: headSha, ...(claims.usableStillOpenNote ? { note: claims.usableStillOpenNote } : {}) });
      } else {
        result.push({ ...prev });
      }
      continue;
    }
    if (claims?.usableStillOpen) {
      result.push({ ...prev, verification: 'STILL_OPEN', checked_head_sha: headSha, ...(claims.usableStillOpenNote ? { note: claims.usableStillOpenNote } : {}) });
    } else if (claims?.usableResolution && !unverifiedBlockerIds.has(prev.id)) {
      result.push({ ...prev, verification: claims.usableResolution.verification, checked_head_sha: headSha, note: claims.usableResolution.note });
    } else if (claims?.unusableStillOpen) {
      result.push({ ...prev, verification: 'STILL_OPEN', checked_head_sha: headSha });
    } else if (assignedBlockerIds.has(prev.id) || unverifiedBlockerIds.has(prev.id)) {
      result.push({ ...prev, verification: 'UNVERIFIED', checked_head_sha: headSha });
    } else {
      result.push({ ...prev, verification: 'UNVERIFIED', checked_head_sha: headSha });
    }
  }

  let nextNum = result.reduce((m, f) => Math.max(m, /^F(\d+)$/.test(f.id) ? parseInt(f.id.slice(1), 10) : 0), 0) + 1;
  const byKey = new Map(result.map((f) => [`${f.path}\0${f.title}`, f]));
  const p3List = [];
  let omittedBlockers = 0;

  for (const nf of newFindings) {
    if (nf.severity === 'P3') {
      if (p3List.length < MAX_P3_ENTRIES) {
        p3List.push({ id: `F${String(nextNum++).padStart(3, '0')}`, ...nf, verification: 'OPEN', checked_head_sha: headSha });
      }
      continue;
    }
    const key = `${nf.path}\0${nf.title}`;
    const existing = byKey.get(key);
    if (existing) {
      // Reopened entry keeps its stored failure_path.
      existing.verification = 'OPEN';
      existing.checked_head_sha = headSha;
      delete existing.note;
    } else if (result.length < MAX_FINDINGS) {
      const entry = { id: `F${String(nextNum++).padStart(3, '0')}`, ...nf, verification: 'OPEN', checked_head_sha: headSha };
      result.push(entry);
      byKey.set(key, entry);
    } else {
      omittedBlockers += 1;
    }
  }

  return { findings: [...result, ...p3List], omittedBlockers };
}
