// Pure helpers for the unified review: re-exports shared diff/ignore helpers plus legacy filePriority.

export {
  DEFAULT_IGNORE,
  parseIgnorePatterns,
  matchesIgnore,
  decodeGitPath,
  splitDiffByFile,
  assertDiffCoverage,
} from './shared-diff.mjs';

// Lockfiles, docs, fixtures and tests are reviewed after source files when the shard
// count has to be limited.
export function filePriority(path) {
  if (/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Package\.resolved)$/.test(path)) return 0;
  if (/\.(md|txt|json|svg|png|jpg|pdf)$/i.test(path)) return 0;
  if (/(^|\/)(tests?|__tests__|docs?|fixtures?)\//i.test(path)) return 0;
  return 1;
}
