// Isolated Option 2 implementation: deterministic, symbol- and hunk-grounded verification questions
// derived from each batch's concrete diff. NOT deployed in production scripts/.

export const ANCHOR = '\nFILES ASSIGNED TO THIS BATCH';

const TEST_FILE_RE = /(^|\/)(tests?|__tests__|ci)\/|(^|\/)test_[^/]+|\.(test|spec)\.[cm]?[jt]sx?$/i;
const TEST_SIGNAL_RE = /\b(assert[A-Za-z0-9_]*|expect|mock|patch|hasattr|skip|xfail)\b/;
const STATE_TOKEN_RE = /\b(running|busy|finished|state|queue|cost|budget|usage|reasoning_tokens|thoughts_tokens|completion_tokens|safe_off[a-z_]*|drain_ui_queue|after)\b|"[A-Z0-9_]+:[A-Z0-9_:]+"|'[A-Z0-9_]+:[A-Z0-9_:]+'/g;
const INTERFACE_LINE_RE = /^[-+](?!\s*#|\s*\/\/)\s*(export\s+(?:async\s+)?(?:function|const|class)|def\s+|async\s+def\s+|class\s+|import\s+|from\s+\S+\s+import\s+|__all__\b)/;
const DEF_NAME_RE = /\b(?:async\s+def|def|export\s+(?:async\s+)?function|function|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const JS_CONST_FN_RE = /\b(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?\(/;
const TEST_NAME_RE = /\bdef\s+(test_[A-Za-z0-9_]+)|\b(?:it|test)\(\s*['"`]([^'"`]{1,60})['"`]/;

function sliceSegmentText(chunk, file, segment) {
  const text = String(chunk?.text ?? '');
  if (!segment || segment.file !== file || typeof segment.from !== 'number' || typeof segment.to !== 'number') {
    return text;
  }
  const lines = text.split('\n');
  const baseLine = typeof segment.totalFrom === 'number' ? segment.totalFrom
    : (typeof chunk.startLine === 'number' ? chunk.startLine : 1);
  const startIdx = Math.max(0, segment.from - baseLine);
  const endIdx = Math.min(lines.length, segment.to - baseLine + 1);
  if (startIdx >= endIdx) return text;
  return lines.slice(startIdx, endIdx).join('\n');
}

function extractDiffLines(text) {
  const added = [];
  const removed = [];
  const hunkContexts = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('@@')) {
      const idx = line.indexOf('@@', 2);
      const ctx = idx >= 0 ? line.slice(idx + 2).trim() : '';
      if (ctx) hunkContexts.push(ctx);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      added.push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removed.push(line.slice(1));
    }
  }
  return { added, removed, hunkContexts };
}

function extractSymbols({ added, removed, hunkContexts }) {
  const prioritized = new Set();
  const fallback = new Set();
  const addFrom = (line, target) => {
    const m1 = DEF_NAME_RE.exec(line);
    if (m1?.[1]) target.add(m1[1]);
    const m2 = JS_CONST_FN_RE.exec(line);
    if (m2?.[1]) target.add(m2[1]);
  };
  for (const line of hunkContexts) addFrom(line, prioritized);
  for (const line of [...added, ...removed]) {
    if (STATE_TOKEN_RE.test(line) || /\bexport\b/.test(line)) {
      STATE_TOKEN_RE.lastIndex = 0;
      addFrom(line, prioritized);
    } else {
      addFrom(line, fallback);
    }
  }
  STATE_TOKEN_RE.lastIndex = 0;
  return [...new Set([...prioritized, ...fallback])].slice(0, 4);
}

function extractTestNames({ added, removed, hunkContexts }) {
  const names = new Set();
  for (const line of [...hunkContexts, ...added, ...removed]) {
    const m = TEST_NAME_RE.exec(line);
    const name = m?.[1] || m?.[2];
    if (name) names.add(name);
  }
  return [...names].slice(0, 4);
}

function extractAssertionTokens(lines) {
  const tokens = new Set();
  for (const line of lines) {
    const m = line.match(/\b(assert[A-Za-z0-9_]*|expect|patch|mock|hasattr|skip)\b/g);
    if (m) for (const t of m) tokens.add(t);
  }
  return [...tokens].slice(0, 4);
}

function extractStateTokens(lines) {
  const tokens = new Set();
  for (const line of lines) {
    const matches = line.match(STATE_TOKEN_RE);
    if (matches) for (const t of matches) tokens.add(t);
  }
  return [...tokens].slice(0, 4);
}

function stemOf(filePath) {
  const base = String(filePath).split('/').at(-1) ?? '';
  return base.replace(/\.(test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/, '').replace(/^test_/, '');
}

function fileQuestionsFor(file, chunk, { baseVersion, segment }) {
  const text = sliceSegmentText(chunk, file, segment);
  if (!text) return [];
  const { added, removed, hunkContexts } = extractDiffLines(text);
  const changedLines = [...added, ...removed];
  if (changedLines.length === 0) return [];

  const out = [];
  const isNewFile = /^\s*new file mode /m.test(String(chunk?.text ?? ''));
  const isTest = TEST_FILE_RE.test(file);
  const symbols = extractSymbols({ added, removed, hunkContexts });
  const symbolLabel = symbols.length ? ` (${symbols.join(', ')})` : '';

  if (isTest || changedLines.some((l) => TEST_SIGNAL_RE.test(l))) {
    const testNames = extractTestNames({ added, removed, hunkContexts });
    const tokens = extractAssertionTokens(changedLines);
    const testLabel = testNames.length ? `tests: ${testNames.join(', ')}` : 'modified test checks';
    const tokenLabel = tokens.length ? `; signals: ${tokens.join(', ')}` : '';
    out.push(`- [Test integrity — ${file}] (${testLabel}${tokenLabel}): Verify whether a real defect in the protected behavior would still cause each modified assertion, mock, or patch to fail rather than passing vacuously.`);
  }

  const hasInterfaceChange = text.split('\n').some((l) => INTERFACE_LINE_RE.test(l));
  if (!isTest && hasInterfaceChange && symbols.length > 0) {
    out.push(`- [Interface & caller contract — ${file}] (${symbols.join(', ')}): Grep safe-target/ for actual callers and importers (do not stop at re-export facades) and verify argument, key, and return-value contracts match.`);
  }

  const stateTokens = extractStateTokens(changedLines);
  if (!isTest && stateTokens.length > 0) {
    out.push(`- [State & lifecycle — ${file}]${symbolLabel} (tokens: ${stateTokens.join(', ')}): Trace state transitions, callback/cleanup ordering, budget/accounting, and error-recovery paths across callers and handlers.`);
  }

  // Only ask for pre-change comparison when the file actually existed before this PR.
  if (!isTest && !isNewFile && removed.length > 0 && added.length > 0 && symbols.length > 0) {
    const oldSource = baseVersion ? `base-target/${file}` : 'the removed diff lines';
    out.push(`- [Behavior preservation — ${file}] (${symbols.join(', ')}): Compare ${oldSource} against the new code for inputs, defaults, side effects, early returns, and exception handling; verify any behavioral change is authorized by the PR requirements.`);
  }

  return out;
}

export function buildVerificationQuestions({ assigned = [], byPath, otherFiles = [], baseVersion = false, segment = null, maxQuestions = 6 }) {
  const perFile = assigned.map((file) => fileQuestionsFor(file, byPath?.get(file), { baseVersion, segment })).filter((list) => list.length > 0);
  const questions = [];
  const push = (q) => {
    if (questions.length < maxQuestions && !questions.includes(q)) questions.push(q);
  };

  // Round-robin across files so one large file cannot starve the rest of a multi-file batch.
  const maxDepth = Math.max(0, ...perFile.map((list) => list.length));
  for (let depth = 0; depth < maxDepth && questions.length < maxQuestions; depth += 1) {
    for (const list of perFile) {
      if (depth < list.length) push(list[depth]);
      if (questions.length >= maxQuestions) break;
    }
  }

  const assignedStems = assigned.filter((f) => !TEST_FILE_RE.test(f)).map(stemOf).filter((s) => s.length >= 3);
  if (assignedStems.length > 0 && otherFiles.length > 0) {
    const relatedTests = otherFiles.filter((f) => TEST_FILE_RE.test(f) && assignedStems.some((s) => f.toLowerCase().includes(s.toLowerCase()))).slice(0, 4);
    if (relatedTests.length > 0) {
      push(`- [Related changed tests in other batches]: ${relatedTests.join(', ')} — inspect if needed to verify contract or assertion alignment.`);
    }
  }

  return questions;
}

export function formatVerificationFocus(questions) {
  if (!questions?.length) return '';
  return [
    'VERIFICATION FOCUS (derived from concrete changes in this batch; starting angles, NOT an exhaustive checklist — still audit every assigned diff line for other P0-P2 defects):',
    ...questions,
  ].join('\n');
}

export function applyOption2Focus(prompt, opts) {
  const first = prompt.indexOf(ANCHOR);
  if (first < 0 || prompt.indexOf(ANCHOR, first + 1) >= 0) {
    throw new Error('production prompt no longer contains the unique FILES ASSIGNED anchor; update option2-focus');
  }
  const questions = buildVerificationQuestions(opts);
  const block = formatVerificationFocus(questions);
  if (!block) return prompt;
  return `${prompt.slice(0, first)}\n\n${block}${prompt.slice(first)}`;
}
