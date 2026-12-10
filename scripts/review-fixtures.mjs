// Generates and verifies the shared v3 contract fixtures from the real parser, serializer, and evaluator.
//
//   npm run review:fixtures            writes tests/fixtures/review-contract.json
//   npm run test:compat -- [--in file] evaluates a fixtures file with the consumer-side code
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOT_LOGIN, SCHEMA_VERSION_V3, evaluateV3Comment, renderV3Comment } from './review-lite-contract.mjs';

export const FIXTURES_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tests/fixtures/review-contract.json');

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const HA = 'a'.repeat(40);
const S3 = '3'.repeat(64);
const S4 = '4'.repeat(64);
const S5 = '5'.repeat(64);

const baseScope = (overrides = {}) => ({
  merge_base_sha: H2, requirements_sha256: S3, requirements_truncated: false,
  files_sha256: S4, total_files: 5, skipped_files: 0, ...overrides,
});

const baseCoverage = (overrides = {}) => ({
  kind: 'full', files_total: 4, files_assigned: 4, files_unassigned: 0, files_failed: 0,
  bytes_total: 12000, bytes_unassigned: 0, unassigned_paths: [], failed_paths: [], not_examined_paths: [], ...overrides,
});

export function buildFixtures() {
  const cases = [
    {
      name: 'v3_full_ready',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'review concluded; no unresolved blocking findings',
          scope: baseScope({ skipped_files: 1 }), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 42, warnings: [] },
          evidence: { status: 'used', sha256: S5 }, findings: [], run_id: '1001', updated_at: '2026-12-06T00:00:00Z',
        },
      },
      expected: { decision: 'READY', fatal: false },
    },
    {
      name: 'v3_partial_ready_with_failed_and_partial_batches',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'partial review concluded; no unresolved blocking findings',
          scope: baseScope({ total_files: 120 }), review: { kind: 'full' },
          batches: { total: 8, usable: 7, partial: 1, failed: 1 },
          coverage: baseCoverage({
            kind: 'partial', files_total: 120, files_assigned: 30, files_unassigned: 84, files_failed: 6,
            bytes_total: 900000, bytes_unassigned: 512000,
            unassigned_paths: ['src/big/a.js'], failed_paths: ['src/c.js'], not_examined_paths: ['src/b.js'],
          }),
          execution: {
            elapsed_seconds: 293,
            warnings: [
              { code: 'malformed_output', count: 1, detail: 'deepseek batch 1: malformed' },
              { code: 'fallback_used', count: 1, detail: 'gemini' },
              { code: 'batch_failed', count: 1, detail: 'batch 3' },
            ],
          },
          evidence: { status: 'absent' },
          findings: [{
            id: 'F001', severity: 'P2', title: 'Retry drops the last item', path: 'src/a.js',
            failure_path: 'batch of 1 -> loop exits early -> item lost',
            verification: 'FIXED', checked_head_sha: H1, note: 'loop bound now inclusive',
          }],
          run_id: '1002', updated_at: '2026-12-06T00:05:00Z',
        },
      },
      expected: { decision: 'READY', fatal: false },
    },
    {
      name: 'f001_contradictory_full_with_failed_batch_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'contradictory',
          scope: baseScope({ total_files: 10 }), review: { kind: 'full' },
          batches: { total: 2, usable: 1, partial: 0, failed: 1 },
          coverage: baseCoverage({ kind: 'full', files_total: 10, files_assigned: 5, files_failed: 5, bytes_total: 10000, failed_paths: ['src/c.js'] }),
          execution: { elapsed_seconds: 60, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1003', updated_at: '2026-12-06T00:05:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'contradictory_full_with_not_examined_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'contradictory not_examined',
          scope: baseScope({ total_files: 4 }), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ kind: 'full', files_total: 4, files_assigned: 4, not_examined_paths: ['src/a.js'] }),
          execution: { elapsed_seconds: 60, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1015', updated_at: '2026-12-06T00:09:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'full_files_total_mismatch_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'current full review with inconsistent file count',
          scope: baseScope({ total_files: 5 }), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ files_total: 3, files_assigned: 3 }),
          execution: { elapsed_seconds: 30, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1020', updated_at: '2026-12-06T00:10:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'full_skipped_files_mismatch_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'current full review with inconsistent file count',
          scope: baseScope({ total_files: 5, skipped_files: 2 }), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ files_total: 5, files_assigned: 5 }),
          execution: { elapsed_seconds: 30, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1021', updated_at: '2026-12-06T00:10:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'partial_full_files_total_mismatch_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'current full review with inconsistent file count',
          scope: baseScope({ total_files: 10 }), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ kind: 'partial', files_total: 8, files_assigned: 5, files_unassigned: 3, bytes_unassigned: 100, unassigned_paths: ['src/x.js'] }),
          execution: { elapsed_seconds: 30, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1022', updated_at: '2026-12-06T00:10:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'v3_incremental_changes_requested',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: HA, currentHead: HA, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: HA,
          status: 'CHANGES_REQUESTED', reason: '1 unresolved blocking finding(s)',
          scope: baseScope(), review: { kind: 'incremental', from_sha: H1 },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ files_total: 1, files_assigned: 1, bytes_total: 1200 }),
          execution: { elapsed_seconds: 35, warnings: [] },
          evidence: { status: 'stale' },
          findings: [{
            id: 'F001', severity: 'P1', title: 'Auth check bypassed', path: 'src/auth.js',
            failure_path: 'missing guard -> unauthenticated write', verification: 'OPEN', checked_head_sha: HA,
          }],
          run_id: '1004', updated_at: '2026-12-06T00:06:00Z',
        },
      },
      expected: { decision: 'CHANGES_REQUESTED', fatal: false },
    },
    {
      name: 'v3_stopped_findings_overflow',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'STOPPED', stop_code: 'findings_overflow', omitted_blockers: 2,
          reason: 'findings_overflow: >40 P0-P2 blockers',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 0, partial: 0, failed: 0 },
          execution: { elapsed_seconds: 10, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1005', updated_at: '2026-12-06T00:07:00Z',
        },
      },
      expected: { decision: 'STOPPED', fatal: false, stop_code: 'findings_overflow' },
    },
    {
      name: 'v3_closed_history_beyond_40_with_pending_omitted',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'CHANGES_REQUESTED', reason: '1 unresolved blocking finding(s)', pending_omitted: 2,
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ kind: 'partial', files_total: 5, files_unassigned: 1, unassigned_paths: ['src/big.js'] }),
          execution: { elapsed_seconds: 20, warnings: [] },
          evidence: { status: 'absent' },
          findings: Array.from({ length: 41 }, (_, i) => ({
            id: `F${String(i + 1).padStart(3, '0')}`, severity: 'P2', title: `Issue ${i + 1}`, path: 'src/auth.js', failure_path: '',
            ...(i === 40 ? { verification: 'OPEN' } : { verification: 'REFUTED', note: 'guard exists' }), checked_head_sha: H1,
          })),
          run_id: '1017', updated_at: '2026-12-10T00:00:00Z',
        },
      },
      expected: { decision: 'CHANGES_REQUESTED', fatal: false },
    },
    {
      name: 'untrusted_forged_user_author_rejected',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        authorLogin: 'mallory', authorType: 'User',
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'forged',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1006', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'untrusted_bot_named_user_type_rejected',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        authorLogin: BOT_LOGIN, authorType: 'User',
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'spoofed type',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1007', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'stale_head_sha_ignored',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: HA, currentHead: HA, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'old head',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1008', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'wrong_repo_ignored',
      input: {
        repo: 'other/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'wrong repo',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1009', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'wrong_pr_number_ignored',
      input: {
        repo: 'owner/repo', prNumber: 999, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'wrong pr',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1010', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'stale_merge_base_ignored',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: HA, currentRequirementsSha256: S3,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'old merge base',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1011', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'stale_requirements_digest_ignored',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S4,
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'old requirements',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 1, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1012', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'corrupted_json_comment_ignored',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        body: '<!-- agent-delivery:v1 -->\n```json\n{not-valid-json\n```\n',
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'legacy_v2_state_rejected_by_v3_consumer',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        body: `<!-- agent-delivery:v1 -->\n\`\`\`json\n${JSON.stringify({ schema_version: 2, repo: 'owner/repo', pr_number: 123, head_sha: H1, status: 'READY', reason: 'legacy v2' })}\n\`\`\`\n`,
      },
      expected: { decision: 'WAIT', fatal: false },
    },
    {
      name: 'missing_seen_blocker_fatal',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: H1, currentHead: H1, currentMergeBase: H2, currentRequirementsSha256: S3,
        seenBlockerIds: ['F001'],
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: H1,
          status: 'READY', reason: 'dropped prior blocker',
          scope: baseScope(), review: { kind: 'full' },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 }, coverage: baseCoverage(),
          execution: { elapsed_seconds: 10, warnings: [] },
          evidence: { status: 'absent' }, findings: [], run_id: '1013', updated_at: '2026-12-06T00:08:00Z',
        },
      },
      expected: { decision: 'WAIT', fatal: true },
    },
    {
      name: 'seen_blocker_preserved_changes_requested',
      input: {
        repo: 'owner/repo', prNumber: 123, localHead: HA, currentHead: HA, currentMergeBase: H2, currentRequirementsSha256: S3,
        seenBlockerIds: ['F001'],
        state: {
          schema_version: SCHEMA_VERSION_V3, repo: 'owner/repo', pr_number: 123, head_sha: HA,
          status: 'CHANGES_REQUESTED', reason: '1 unresolved blocking finding(s)',
          scope: baseScope(), review: { kind: 'incremental', from_sha: H1 },
          batches: { total: 1, usable: 1, partial: 0, failed: 0 },
          coverage: baseCoverage({ files_total: 1, files_assigned: 1, bytes_total: 1200 }),
          execution: { elapsed_seconds: 12, warnings: [] },
          evidence: { status: 'absent' },
          findings: [{
            id: 'F001', severity: 'P1', title: 'Auth check bypassed', path: 'src/auth.js',
            failure_path: 'missing guard -> unauthenticated write', verification: 'STILL_OPEN', checked_head_sha: HA,
          }],
          run_id: '1014', updated_at: '2026-12-06T00:09:00Z',
        },
      },
      expected: { decision: 'CHANGES_REQUESTED', fatal: false },
    },
  ];
  return { schema_version: SCHEMA_VERSION_V3, cases };
}

export function checkFixtures(fixtures) {
  const failures = [];
  if (fixtures?.schema_version !== SCHEMA_VERSION_V3 || !Array.isArray(fixtures.cases)) return ['fixtures file has the wrong shape'];
  for (const c of fixtures.cases) {
    const actual = evaluateV3Comment({
      ...c.input,
      authorLogin: c.input.authorLogin ?? BOT_LOGIN,
      authorType: c.input.authorType ?? 'Bot',
      body: c.input.body ?? renderV3Comment(c.input.state),
    });
    if (actual.decision !== c.expected.decision || actual.fatal !== c.expected.fatal) {
      failures.push(`${c.name}: expected ${JSON.stringify(c.expected)} but got ${JSON.stringify(actual)}`);
    }
    if (c.expected.stop_code && actual.stop_code !== c.expected.stop_code) {
      failures.push(`${c.name}: expected stop_code ${c.expected.stop_code} but got ${actual.stop_code}`);
    }
  }
  return failures;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--check') || args.includes('--in')) {
    const i = args.indexOf('--in');
    const file = i >= 0 ? path.resolve(args[i + 1]) : FIXTURES_PATH;
    const fixtures = JSON.parse(fs.readFileSync(file, 'utf8'));
    const failures = checkFixtures(fixtures);
    if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; return; }
    console.log(`review contract: ${fixtures.cases.length} case(s) ok`);
    return;
  }
  fs.mkdirSync(path.dirname(FIXTURES_PATH), { recursive: true });
  fs.writeFileSync(FIXTURES_PATH, `${JSON.stringify(buildFixtures(), null, 2)}\n`);
  console.log(`Wrote ${FIXTURES_PATH}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
