import { createHash } from 'node:crypto';
import { MAX_ATTEMPTS, MAX_ADAPTIVE_ATTEMPTS, decodeBitset } from './review-contract.mjs';

export const MIN_ATTEMPTS = MAX_ATTEMPTS;
export const HARD_ATTEMPT_CAP = MAX_ADAPTIVE_ATTEMPTS;
export function allocateAttempts(initialBatches) {
  if (!Number.isSafeInteger(initialBatches) || initialBatches < 0) throw new Error('Invalid batch estimate');
  return Math.min(HARD_ATTEMPT_CAP, Math.max(MIN_ATTEMPTS, 4 * initialBatches));
}

const REPORT_BEGIN = '<!-- pr-bot:report:begin -->';
const REPORT_END = '<!-- pr-bot:report:end -->';
const TRAILING_REPORT_RE = /\n##\s+(?:Implementation Report|Test Results|Test Report|Verification Report|实施报告|测试结果|验证报告)\s*\n[\s\S]*$/i;

// Separate formal requirement contract from mutable implementation/test reports.
// Conservatively falls back to the full body on malformed markers or empty contract.
export function extractRequirementsContract(body) {
  const raw = String(body ?? '');
  const beginCount = raw.split(REPORT_BEGIN).length - 1;
  const endCount = raw.split(REPORT_END).length - 1;
  if (beginCount > 0 || endCount > 0) {
    if (beginCount !== 1 || endCount !== 1) return raw;
    const start = raw.indexOf(REPORT_BEGIN);
    const end = raw.indexOf(REPORT_END);
    if (end < start) return raw;
    const stripped = `${raw.slice(0, start)}${raw.slice(end + REPORT_END.length)}`.trim();
    return stripped.length ? stripped : raw;
  }
  const match = TRAILING_REPORT_RE.exec(raw);
  if (match && !/\n##\s+/.test(match[0].slice(1).replace(/^##[^\n]*\n/, ''))) {
    const stripped = raw.slice(0, match.index).trim();
    if (stripped.length) return stripped;
  }
  return raw;
}

// Bind evidence to the formal requirements contract the reviewer is given, not mutable reports.
export function requirementsHash(pr) {
  const contract = extractRequirementsContract(pr?.body ?? '');
  return createHash('sha256').update(JSON.stringify([pr?.title ?? '', contract])).digest('hex');
}

// A comparison is usable only for a complete, forward, non-structural change.
// Do not infer coverage from an unchanged path, a partial GitHub compare, or a force-push.
// The result is a CANDIDATE for impact review, never evidence of completed coverage.
export function revisionCandidates({ baseline, head, scope, files, requirements, comparison, findings = [] }) {
  const all = [...files].sort();
  const full = (reason) => ({ mode: 'full', files: all, reason });
  if (!baseline || baseline.head_sha === head) return full('no distinct completed baseline');
  if (baseline.merge_base_sha !== scope.merge_base_sha || baseline.files_sha256 !== scope.files_sha256
      || baseline.total_files !== scope.total_files || baseline.skipped_files !== scope.skipped_files
      || baseline.requirements_sha256 !== requirements) return full('baseline scope or requirements changed');
  if (!comparison || comparison.status !== 'ahead' || comparison.behind_by !== 0
      || comparison.merge_base_commit?.sha !== baseline.head_sha || comparison.base_commit?.sha !== baseline.head_sha
      || !Array.isArray(comparison.files) || comparison.files.length === 0 || comparison.files.length >= 300) {
    return full('revision comparison is unavailable, incomplete, or not a forward change');
  }
  const paths = new Set(all);
  const changed = comparison.files.map(f => f.filename);
  if (changed.some((f, i) => !paths.has(f) || comparison.files[i].status !== 'modified')
      || new Set(changed).size !== changed.length) return full('structural or out-of-scope revision change');
  const blockerPaths = findings.filter(f => f.severity !== 'P3').map(f => f.path);
  if (blockerPaths.some(p => !paths.has(p))) return full('historical blocker outside the reviewable scope');
  const required = [...new Set([...changed, ...blockerPaths])].sort();
  if (required.length >= all.length) return full('revision requires full coverage');
  return { mode: 'revision', files: required, changed: [...changed].sort(), blocker_paths: [...new Set(blockerPaths)].sort(), baseline_head_sha: baseline.head_sha,
    reason: 'exact forward delta and historical blocker paths; mandatory impact verification still required' };
}

// The optional local Git delta is bound to the exact baseline and current HEAD.
// Independently require the complete API comparison path set. Reject structural,
// binary, mode-changing or oversized delta chunks.
export function revisionDeltaChunks({ plan, delta, head, limit }) {
  if (!delta || delta.base !== plan.baseline_head_sha || delta.head !== head || !Array.isArray(delta.chunks)) return null;
  const chunks = delta.chunks;
  if (chunks.length !== plan.changed.length || new Set(chunks.map(c => c.path)).size !== chunks.length ||
      chunks.some(c => !plan.changed.includes(c.path) || c.status !== 'modified' || !Number.isSafeInteger(c.bytes) || c.bytes <= 0 || c.bytes > limit ||
        !/^@@ -\d/m.test(c.text) || /^(?:Binary files .* differ|GIT binary patch|old mode |new mode |similarity index |rename from |rename to )/m.test(c.text) ||
        !/^index [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)$/m.test(c.text))) return null;
  if (chunks.reduce((sum, c) => sum + c.bytes, 0) > limit) return null;
  return new Map(chunks.map(c => [c.path, c]));
}

export function revisionProof({ plan, state, output, reads, scopeFiles = null, onReject = () => {} }) {
  const reject = reason => { onReject(reason); return null; };
  let coveredSet = null;
  if (typeof state.coverage_bitset === 'string' && Array.isArray(scopeFiles)) {
    const decoded = decodeBitset(state.coverage_bitset, scopeFiles.length);
    if (decoded) {
      const sorted = [...scopeFiles].sort();
      coveredSet = new Set([...decoded].map(i => sorted[i]));
    }
  }
  const isFileCovered = (p) => (coveredSet ? coveredSet.has(p) : state.reviewed_files.includes(p));
  if (!plan || plan.mode !== 'revision' || !plan.files.every(isFileCovered)) return reject('candidate_coverage_incomplete');
  if (output?.coverage?.complete !== true || !Array.isArray(output.coverage.unreviewedPaths) || output.coverage.unreviewedPaths.length !== 0) return reject('coverage_not_complete');
  const impact = output?.revision_impact;
  if (impact?.reuse_safe !== true) return reject('reuse_not_affirmed');
  if (!['local', 'cross_file'].includes(impact.scope)) return reject('impact_scope_uncertain');
  if (typeof impact.evidence !== 'string' || impact.evidence.trim().length < 30 || !Array.isArray(impact.checked_paths)) return reject('impact_evidence_missing');
  const paths = [...new Set(impact.checked_paths)];
  if (!paths.length || paths.length > 12 || paths.some(p => typeof p !== 'string' || !p || p.length > 1000 || !reads.get('safe:' + p)?.spans?.length)) return reject('impact_read_evidence_missing');
  // Require relevant current-file Reads, not arbitrary reads of unrelated files.
  if (impact.scope === 'local' && !plan.changed.every(p => paths.includes(p))) return reject('local_changed_path_not_read');
  if (impact.scope === 'cross_file' && !paths.some(p => !plan.files.includes(p))) return reject('cross_file_read_missing');
  if (state.findings.some(f => f.severity !== 'P3' && (f.checked_head_sha !== state.head_sha || f.verification === 'UNCERTAIN'))) return reject('historical_blocker_unverified');
  return { revision_from_sha: plan.baseline_head_sha, reviewed_paths: [...plan.files],
    impact_evidence: impact.evidence.trim().slice(0, 600), impact_checked_paths: paths.sort() };
}
