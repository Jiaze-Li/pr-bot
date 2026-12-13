import crypto from 'node:crypto';
import { FIELD_LIMITS, MAX_FINDINGS, MAX_P3_ENTRIES, SEVERITIES, isBlockingV3 } from './review-lite-contract.mjs';

const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
const higherSeverity = (a, b) => ((SEVERITY_RANK[a] ?? 99) <= (SEVERITY_RANK[b] ?? 99) ? a : b);
const normPart = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const normPath = (s) => String(s ?? '');
const issueIdentityKey = (f) => `${normPath(f.path)}\0${normPart(f.title)}\0${normPart(f.failure_path)}`;

export function computeFindingId(f) {
  const hash = crypto.createHash('sha256').update(issueIdentityKey(f), 'utf8').digest('hex').slice(0, 32);
  return `F-${hash}`;
}

export function computeAssignmentRef(blocker, headSha) {
  const basis = `${String(headSha ?? '')}\0${normPart(blocker?.id)}\0${issueIdentityKey(blocker ?? {})}`;
  return crypto.createHash('sha256').update(basis, 'utf8').digest('hex').slice(0, 8);
}

export const LITE_RESULT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['findings', 'prior_findings', 'complete'],
  properties: {
    summary: { type: 'string' }, complete: { type: 'boolean' }, not_examined: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['severity', 'title', 'path', 'failure_path'],
        properties: {
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] }, title: { type: 'string' }, path: { type: 'string' }, failure_path: { type: 'string' },
          // Only for challenging an already closed finding; never stored as-is.
          reopens: { type: 'string' }, new_evidence: { type: 'string' },
        },
      },
    },
    prior_findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'ref', 'verification', 'note'],
        properties: { id: { type: 'string' }, ref: { type: 'string' }, verification: { type: 'string', enum: ['FIXED', 'STILL_OPEN', 'REFUTED', 'UNVERIFIED'] }, note: { type: 'string' } },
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
const FINDING_KEYS = new Set(['severity', 'title', 'path', 'failure_path', 'reopens', 'new_evidence']);
const PRIOR_KEYS = new Set(['id', 'ref', 'verification', 'note']);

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
      for (const k of ['reopens', 'new_evidence']) if (k in item && (typeof item[k] !== 'string' || !item[k].trim())) delete item[k];
      if (item.new_evidence) { const t = truncateMarked(item.new_evidence, FIELD_LIMITS.note); item.new_evidence = t.value; normalized ||= t.changed; }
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
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id.trim() || typeof p.ref !== 'string' || !p.ref.trim() || !validVerif || typeof p.note !== 'string' || p.note.length > FIELD_LIMITS.note) return false;
  if (['FIXED', 'REFUTED'].includes(p.verification) && !p.note.trim()) return false;
  return true;
}

function buildAssignedBlockerMap(assignedBlockers = [], assignedBlockerIds = []) {
  const map = new Map();
  if (Array.isArray(assignedBlockers) && assignedBlockers.length > 0) {
    for (const b of assignedBlockers) {
      if (b && typeof b.id === 'string' && b.id) map.set(b.id, typeof b.ref === 'string' ? b.ref : null);
    }
    return map;
  }
  for (const id of assignedBlockerIds ?? []) {
    if (typeof id === 'string' && id) map.set(id, null);
  }
  return map;
}

export function validateLitePayload(value, { assignedPaths = [], assignedBlockers = [], assignedBlockerIds = [] } = {}) {
  if (!value || typeof value !== 'object') return 'payload must be an object';
  if (typeof value.complete !== 'boolean') return 'complete must be a boolean';
  if (!Array.isArray(value.findings)) return 'findings must be an array';
  if (!Array.isArray(value.prior_findings)) return 'prior_findings must be an array';
  for (const f of value.findings) if (!isValidFindingItem(f)) return 'invalid finding entry';
  for (const p of value.prior_findings) if (!isValidPriorItem(p)) return 'invalid prior_findings entry';

  const assignedMap = buildAssignedBlockerMap(assignedBlockers, assignedBlockerIds);
  const seenPrior = new Set();
  for (const p of value.prior_findings) {
    if (seenPrior.has(p.id)) return `duplicate verdict for blocker ${p.id}`;
    if (!assignedMap.has(p.id)) return `unassigned blocker verdict ${p.id}`;
    const expectedRef = assignedMap.get(p.id);
    if (expectedRef && p.ref !== expectedRef) return `mismatched assignment ref for blocker ${p.id}`;
    seenPrior.add(p.id);
  }
  for (const id of assignedMap.keys()) {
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

// Maps the rejection reasons produced above to fixed codes for logs; reasons can carry model-chosen ids and keys.
const HOST_REJECTIONS = [
  ['output is not a JSON object', 'invalid_type'], ['payload must be an object', 'invalid_type'],
  ['complete must be a boolean', 'invalid_type'], ['findings must be an array', 'invalid_type'],
  ['prior_findings must be an array', 'invalid_type'], ['not_examined must be an array', 'invalid_type'],
  ['unknown ', 'forbidden_field'], ['invalid finding entry', 'invalid_finding'], ['invalid prior_findings entry', 'invalid_prior_entry'],
  ['duplicate verdict for blocker ', 'duplicate_verdict'], ['unassigned blocker verdict ', 'unassigned_verdict'],
  ['mismatched assignment ref ', 'assignment_ref_mismatch'], ['missing verdict for assigned blocker ', 'missing_verdict'],
  ['complete:false requires ', 'missing_not_examined'], ['all_not_examined', 'all_not_examined'],
];

export function hostRejectionCode(reason) {
  if (/^unknown container field: (coverage|revision_impact)$/.test(reason)) return 'forbidden_legacy_field';
  return HOST_REJECTIONS.find(([prefix]) => String(reason).startsWith(prefix))?.[1] ?? 'other';
}

export function salvageItems(raw, { assignedBlockers = [], assignedBlockerIds = [] } = {}) {
  if (!raw || typeof raw !== 'object') return { findings: [], stillOpenIds: [] };
  const norm = normalizeLiteOutput(raw);
  const src = norm.value ?? raw;
  const findings = Array.isArray(src.findings) ? src.findings.filter(isValidFindingItem) : [];
  const assignedMap = buildAssignedBlockerMap(assignedBlockers, assignedBlockerIds);
  const idCounts = new Map();
  if (Array.isArray(src.prior_findings)) {
    for (const p of src.prior_findings) {
      if (p && typeof p.id === 'string') idCounts.set(p.id, (idCounts.get(p.id) ?? 0) + 1);
    }
  }
  const stillOpenIds = Array.isArray(src.prior_findings)
    ? src.prior_findings
      .filter((p) => {
        if (!isValidPriorItem(p) || p.verification !== 'STILL_OPEN') return false;
        if (idCounts.get(p.id) !== 1) return false;
        if (!assignedMap.has(p.id)) return false;
        const expectedRef = assignedMap.get(p.id);
        return !expectedRef || p.ref === expectedRef;
      })
      .map((p) => p.id)
    : [];
  return { findings, stillOpenIds };
}

export function evaluateExecution({ outcome, assignedPaths, assignedBlockers = [], assignedBlockerIds = [] }) {
  const meta = outcome?.meta ?? {};
  const hardFailure = !outcome?.ok || outcome?.errorKind !== 'none' || meta.exploration_stop_reason === 'wall_time' || meta.truncation_recovery;
  if (hardFailure) {
    return {
      usable: false, partial: false, notExamined: [],
      salvage: salvageItems(outcome?.structured, { assignedBlockers, assignedBlockerIds }),
      reason: outcome?.error ?? meta.exploration_stop_reason ?? outcome?.errorKind ?? 'execution_failed',
      normalized: false,
    };
  }
  const norm = normalizeLiteOutput(outcome.structured);
  if (norm.fatalNoRepair) {
    return { usable: false, partial: false, notExamined: [], salvage: salvageItems(outcome.structured, { assignedBlockers, assignedBlockerIds }), reason: norm.fatalNoRepair, noRepair: true, normalized: false };
  }
  const assignedMap = buildAssignedBlockerMap(assignedBlockers, assignedBlockerIds);
  let normalized = norm.normalized;
  if (Array.isArray(norm.value.prior_findings)) {
    const kept = norm.value.prior_findings.filter((p) => !(p && typeof p === 'object' && !Array.isArray(p) && typeof p.id === 'string' && p.id.trim() && !assignedMap.has(p.id)));
    if (kept.length !== norm.value.prior_findings.length) {
      norm.value.prior_findings = kept;
      normalized = true;
    }
  }
  const valErr = validateLitePayload(norm.value, { assignedPaths, assignedBlockers, assignedBlockerIds });
  if (valErr) {
    return {
      usable: false, partial: false, notExamined: [],
      salvage: salvageItems(norm.value, { assignedBlockers, assignedBlockerIds }),
      reason: valErr,
      noRepair: valErr === 'all_not_examined',
      normalized,
    };
  }
  const notExamined = norm.value.complete ? [] : [...new Set(norm.value.not_examined.filter((p) => assignedPaths.includes(p)))].slice(0, 10);
  return { usable: true, partial: !norm.value.complete, notExamined, structured: norm.value, normalized };
}

// Merges prior findings, per-blocker claims across batches/attempts (F002), and new findings.
export function mergeLiteFindings({ priorFindings = [], blockerClaims = new Map(), newFindings = [], headSha, assignedBlockerIds = new Set(), unverifiedBlockerIds = new Set(), applyResolutions = true, publishedIds = new Set() }) {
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

  const byKey = new Map(result.map((f) => [issueIdentityKey(f), f]));
  const byId = new Map(result.map((f) => [f.id, f]));
  const closedBefore = new Set(priorFindings.filter((f) => f.severity !== 'P3' && !isBlockingV3(f)).map((f) => f.id));

  // Collapse identical reports from different batches/attempts first, keeping the highest severity.
  const reports = new Map();
  for (const nf of newFindings) {
    const key = issueIdentityKey(nf);
    const seen = reports.get(key);
    reports.set(key, seen ? { ...seen, ...nf, severity: higherSeverity(seen.severity, nf.severity) } : { ...nf });
  }

  const candidates = []; // blockers that need a free slot: new ones and reopened ones
  const p3List = [];
  for (const [key, { reopens, new_evidence: evidence, ...nf }] of reports) {
    // A closed entry may have been compacted, so also match on the id derived from the original description.
    let existing = byKey.get(key) ?? byId.get(computeFindingId(nf));
    const referenced = reopens && evidence ? byId.get(reopens) : null;
    if (!existing && referenced && closedBefore.has(referenced.id) && referenced.path === nf.path) existing = referenced;
    if (existing) {
      if (nf.severity === 'P3') continue;
      if (closedBefore.has(existing.id)) {
        // A refutation stands until someone brings new current-code evidence. A re-reported FIXED issue is a regression.
        if (existing.verification === 'REFUTED' && !evidence) continue;
        const reopened = { ...existing, ...nf, severity: higherSeverity(existing.severity, nf.severity), verification: 'OPEN', checked_head_sha: headSha };
        if (evidence) reopened.note = evidence; else delete reopened.note;
        candidates.push(reopened);
      } else {
        existing.severity = higherSeverity(existing.severity, nf.severity);
        existing.verification = 'OPEN';
        existing.checked_head_sha = headSha;
        delete existing.note;
      }
      continue;
    }
    const entry = { id: computeFindingId(nf), ...nf, verification: 'OPEN', checked_head_sha: headSha };
    if (nf.severity !== 'P3') candidates.push(entry);
    else if (p3List.length < MAX_P3_ENTRIES) p3List.push(entry);
  }

  // Earlier open findings always keep their slot, then ids already published during this run, then by severity.
  candidates.sort((a, b) => (publishedIds.has(b.id) - publishedIds.has(a.id)) || (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]));
  let open = result.filter(isBlockingV3).length;
  let omittedBlockers = 0;
  for (const c of candidates) {
    if (open >= MAX_FINDINGS) { omittedBlockers += 1; continue; }
    open += 1;
    const at = result.findIndex((f) => f.id === c.id);
    if (at >= 0) result[at] = c; else result.push(c);
  }

  return { findings: [...result, ...p3List], omittedBlockers };
}
