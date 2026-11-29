import { createHash } from 'node:crypto';

// Allocation is deterministic, recorded once, and never refreshed by a push.
// A legacy PR may adopt the new allocation once; its already-spent calls survive.
import { MAX_ATTEMPTS, MAX_ADAPTIVE_ATTEMPTS } from './review-contract.mjs';
export const MIN_ATTEMPTS = MAX_ATTEMPTS;
export const HARD_ATTEMPT_CAP = MAX_ADAPTIVE_ATTEMPTS;
export function allocateAttempts(initialBatches) {
  if (!Number.isSafeInteger(initialBatches) || initialBatches < 0) throw new Error('Invalid batch estimate');
  return Math.min(HARD_ATTEMPT_CAP, Math.max(MIN_ATTEMPTS, 4 * initialBatches));
}

// Bind evidence to the same requirements the reviewer was given, not just to a file list.
export function requirementsHash(pr) {
  return createHash('sha256').update(JSON.stringify([pr.title ?? '', pr.body ?? ''])).digest('hex');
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
  return { mode: 'revision', files: required, changed: [...changed].sort(), baseline_head_sha: baseline.head_sha,
    reason: 'exact forward delta and historical blocker paths; mandatory impact verification still required' };
}

export function revisionProof({ plan, state, output, reads }) {
  if (!plan || plan.mode !== 'revision' || !plan.files.every(p => state.reviewed_files.includes(p))) return null;
  if (output?.coverage?.complete !== true || !Array.isArray(output.coverage.unreviewedPaths) || output.coverage.unreviewedPaths.length !== 0) return null;
  const impact = output?.revision_impact;
  if (impact?.reuse_safe !== true || typeof impact.evidence !== 'string' || impact.evidence.trim().length < 30 || !Array.isArray(impact.checked_paths)) return null;
  const paths = [...new Set(impact.checked_paths)];
  if (!paths.length || paths.length > 12 || paths.some(p => typeof p !== 'string' || !p || p.length > 1000 || !reads.get(`safe:${p}`)?.spans?.length) || !paths.some(p => !plan.files.includes(p))) return null;
  if (state.findings.some(f => f.severity !== 'P3' && (f.checked_head_sha !== state.head_sha || f.verification === 'UNCERTAIN'))) return null;
  return { revision_from_sha: plan.baseline_head_sha, reviewed_paths: [...plan.files],
    impact_evidence: impact.evidence.trim().slice(0, 600), impact_checked_paths: paths.sort() };
}
