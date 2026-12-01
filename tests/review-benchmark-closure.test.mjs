// Reusable offline checks for Read-path attribution and transcript reconstruction.
// Historical evidence replay and turn-accounting checks remain at the pinned archive commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReadOnlyToolGateway } from '../scripts/tool-gateway.mjs';
import { readKeyFor, visibleReadsFromTranscript } from '../benchmark/review-quality/round2.mjs';
import { reconstructRecord } from '../benchmark/review-quality/reconstruct-round2.mjs';

const L = { cwd: '/w', safeRoot: '/w/safe-target', contextRoot: '/w/.review-context' };

test('lexical attribution: absolute, workdir-relative and safe-root-relative inputs reach the same key', () => {
  assert.equal(readKeyFor('/w/safe-target/a/b.py', L), 'safe:a/b.py', 'absolute');
  assert.equal(readKeyFor('safe-target/a/b.py', L), 'safe:a/b.py', 'relative to the gateway cwd');
  assert.equal(readKeyFor('a/b.py', L), 'safe:a/b.py', 'safe-root-relative (Glob/Grep output form)');
  assert.equal(readKeyFor('base-version/a/b.py', L), 'safe:base-version/a/b.py');
  assert.equal(readKeyFor('/w/.review-context/pr.diff', L), 'ctx:pr.diff');
  assert.equal(readKeyFor('.review-context/pr.diff', L), 'ctx:pr.diff');
  assert.equal(readKeyFor('safe-target/./a/../a/b.py', L), 'safe:a/b.py', 'normalised');
});

test('lexical attribution refuses paths outside both roots, as the Gateway does', () => {
  assert.equal(readKeyFor('/etc/passwd', L), null);
  assert.equal(readKeyFor('../outside.py', L), null);
  assert.equal(readKeyFor('safe-target/../../outside.py', L), null);
  assert.equal(readKeyFor('/w/safe-target-evil/a.py', L), null, 'a root prefix is not containment');
  assert.equal(readKeyFor('', L), null);
});

test('attribution agrees with the real Gateway on a real directory tree (key == Gateway key for every input form)', async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'round2-attr-')));
  try {
    const safe = path.join(work, 'safe-target');
    const ctx = path.join(work, '.review-context');
    fs.mkdirSync(path.join(safe, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(safe, 'base-version', 'pkg'), { recursive: true });
    fs.mkdirSync(ctx, { recursive: true });
    fs.writeFileSync(path.join(safe, 'pkg', 'm.py'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(safe, 'base-version', 'pkg', 'm.py'), 'old1\nold2\n');
    const gateway = new ReadOnlyToolGateway({ safeRoot: safe, contextRoot: ctx, cwd: work, ignorePatterns: [], maxCalls: 50, allowedContextFiles: [] });
    const layout = { cwd: work, safeRoot: safe, contextRoot: ctx };
    const cases = [
      [path.join(safe, 'pkg', 'm.py'), 'safe:pkg/m.py'],
      ['safe-target/pkg/m.py', 'safe:pkg/m.py'],
      ['pkg/m.py', 'safe:pkg/m.py'],
      ['base-version/pkg/m.py', 'safe:base-version/pkg/m.py'],
    ];
    for (const [input, key] of cases) {
      assert.equal(readKeyFor(input, layout), key, input);
      const out = await gateway.executeRead({ file_path: input });
      assert.equal(out.ok, true, `the Gateway itself delivers ${input}`);
      // the production key derivation (collectReads in scripts/review.mjs) applied to the Gateway's own history entry
      const file = gateway.history.at(-1).read.file;
      const fromLog = [['safe', gateway.safeRoot], ['ctx', gateway.contextRoot]].map(([prefix, root]) => ({ prefix, rel: path.relative(root, file) })).find((c) => c.rel && !c.rel.startsWith('..')).prefix
        + ':' + path.relative(gateway.safeRoot, file).split(path.sep).join('/');
      assert.equal(fromLog, key, `Gateway read log key for ${input}`);
    }
    // the tee path: the same inputs, as a transcript
    for (const [input, key] of cases) {
      const text = '[lines=3]\n1: one\n2: two\n3: three\n[EOF]';
      const sink = { calls: new Map([['t', { name: 'mcp__gateway__Read', input: { file_path: input } }]]), results: [{ id: 't', bytes: text.length, is_error: false, text }] };
      const { reads } = visibleReadsFromTranscript(sink, layout);
      assert.deepEqual(reads.get(key)?.spans, [[1, 3]], `visible reads for ${input}`);
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});

test('reconstruction: relative and base-version inputs are attributed, error / footer-less / unrecorded reads are never counted as seen', () => {
  const rec = {
    arm: 'G', workload: 'WX', provider: 'claude', gateway_reads: [{ key: 'safe:a.py', total: 100, spans: [] }],
    transcript: [
      { tool: 'Read', input: { file_path: 'a.py' }, is_error: false, footer_present: true, visible_runs: [[1, 10], [50, 60]] },
      { tool: 'Read', input: { file_path: 'base-version/a.py' }, is_error: false, footer_present: true, visible_runs: [[5, 7]] },
      { tool: 'Read', input: { file_path: 'a.py', offset: 20 }, is_error: true, footer_present: false, visible_runs: [] },
      { tool: 'Read', input: { file_path: 'b.py' }, is_error: false, footer_present: false, visible_runs: [[1, 40]] },
      { tool: 'Read', input: { file_path: 'c.py' }, is_error: false, footer_present: true },
      { tool: 'Read', input: { file_path: '/etc/hosts' }, is_error: false, footer_present: true, visible_runs: [[1, 2]] },
      { tool: 'Grep', input: { pattern: 'x' }, is_error: false },
    ],
  };
  const out = reconstructRecord(rec);
  assert.deepEqual(out.model_visible_reads.map((r) => [r.key, r.merged_runs]), [['safe:a.py', [[1, 10], [50, 60]]], ['safe:base-version/a.py', [[5, 7]]]]);
  assert.equal(out.model_visible_reads[0].total, 100);
  assert.deepEqual(out.unknown_reads.map((u) => u.file_path), ['b.py', 'c.py']);
  assert.deepEqual(out.unattributed_reads.map((u) => u.file_path), ['/etc/hosts']);
  assert.deepEqual(out.cross_check.in_gateway_not_visible, []);
  assert.equal(reconstructRecord({ ...rec, provider: 'deepseek' }), null, 'the DeepSeek loop is not reconstructed');
});
