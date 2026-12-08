import {
  FIELD_LIMITS, MAX_BATCHES, MAX_UNASSIGNED_PATHS, MAX_FAILED_PATHS, MAX_NOT_EXAMINED_PATHS, DISPLAY_PATH_MAX, fullScopeCountError,
} from './review-lite-contract.mjs';

export const MAX_FILES_PER_BATCH = 10;
export const MAX_BYTES_PER_BATCH = 70000;

const TIER1_PATH_RE = /(?:^|[/._-])(migrate|migration|schema|auth|permission|perm|token|store|state|delete|persist|workflow)(?:[/._-]|$)/i;
const TIER1_LINE_RE = /(?:\b(?:DELETE|DROP|UPDATE)\b|\b(?:unlink|rm|chmod|subprocess|exec|catch|except|rescue)\b)/;
const TIER3_PATH_RE = /(?:^|\/)(?:tests?|__tests__|docs?|fixtures?|styles?)\/|\.(?:md|txt|css|scss|less|lock|svg|png|jpg|jpeg|gif|ico|pdf)$/i;
const TIER3_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Package\.resolved)$|\.(?:test|spec)\.[a-z0-9]+$/i;

export function riskTier(chunk, blockerPaths) {
  if (blockerPaths.has(chunk.path)) return 0;
  if (TIER1_PATH_RE.test(chunk.path)) return 1;
  for (const line of chunk.text.split('\n')) {
    if ((line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---')) {
      if (TIER1_LINE_RE.test(line.slice(1))) return 1;
    }
  }
  if (TIER3_FILE_RE.test(chunk.path) || TIER3_PATH_RE.test(chunk.path)) return 3;
  return 2;
}

export function orderChunksByRisk(chunks, blockerPaths = new Set()) {
  return [...chunks]
    .map((c) => ({ ...c, tier: riskTier(c, blockerPaths) }))
    .sort((a, b) => (a.tier - b.tier) || (b.bytes - a.bytes) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Splits a file diff into pieces <= maxBytes at hunk boundaries, then line boundaries,
// preserving file and hunk headers on every piece. Returns null if a single line exceeds maxBytes.
export function splitChunkForBatching(chunk, maxBytes = MAX_BYTES_PER_BATCH) {
  if (chunk.bytes <= maxBytes) return [{ path: chunk.path, text: chunk.text, bytes: chunk.bytes, tier: chunk.tier }];
  const lines = chunk.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const firstHunk = lines.findIndex((l, i) => i > 0 && l.startsWith('@@'));
  const fileHeader = (firstHunk < 0 ? lines : lines.slice(0, firstHunk)).join('\n');
  if (Buffer.byteLength(`${fileHeader}\n`, 'utf8') >= maxBytes) return null;

  const hunks = [];
  let cur = null;
  for (let i = Math.max(0, firstHunk); i < lines.length; i += 1) {
    if (lines[i].startsWith('@@')) {
      cur = { header: lines[i], body: [] };
      hunks.push(cur);
    } else if (cur) {
      cur.body.push(lines[i]);
    }
  }
  if (hunks.length === 0) return null;

  const pieces = [];
  const pushPiece = (pieceLines) => {
    const text = `${pieceLines.join('\n')}\n`;
    pieces.push({ path: chunk.path, text, bytes: Buffer.byteLength(text, 'utf8'), tier: chunk.tier });
  };

  let buf = [fileHeader];
  let bufBytes = Buffer.byteLength(`${fileHeader}\n`, 'utf8');
  for (const hunk of hunks) {
    const hunkText = [hunk.header, ...hunk.body].join('\n');
    const hunkBytes = Buffer.byteLength(`${hunkText}\n`, 'utf8');
    if (bufBytes + hunkBytes <= maxBytes) {
      buf.push(hunk.header, ...hunk.body);
      bufBytes += hunkBytes;
      continue;
    }
    if (buf.length > 1) {
      pushPiece(buf);
      buf = [fileHeader];
      bufBytes = Buffer.byteLength(`${fileHeader}\n`, 'utf8');
    }
    const baseHeaderBytes = Buffer.byteLength(`${fileHeader}\n${hunk.header}\n`, 'utf8');
    if (baseHeaderBytes >= maxBytes) return null;
    let hBuf = [fileHeader, hunk.header];
    let hBytes = baseHeaderBytes;
    for (const line of hunk.body) {
      const lb = Buffer.byteLength(`${line}\n`, 'utf8');
      if (baseHeaderBytes + lb > maxBytes) return null; // single line over limit
      if (hBytes + lb > maxBytes) {
        pushPiece(hBuf);
        hBuf = [fileHeader, hunk.header];
        hBytes = baseHeaderBytes;
      }
      hBuf.push(line);
      hBytes += lb;
    }
    if (hBuf.length > 2) pushPiece(hBuf);
  }
  if (buf.length > 1) pushPiece(buf);
  return pieces;
}

export function packBatches(chunks, { blockerPaths = new Set(), maxBatches = MAX_BATCHES, maxFiles = MAX_FILES_PER_BATCH, maxBytes = MAX_BYTES_PER_BATCH } = {}) {
  const ordered = orderChunksByRisk(chunks, blockerPaths);
  const batches = [];
  const unassigned = []; // { path, bytes, overLimit }

  const fitsNewBatch = (pieces) => {
    let idx = batches.length - 1;
    let tempCur = idx >= 0 ? { files: new Set(batches[idx].files), bytes: batches[idx].bytes } : null;
    let neededBatches = 0;
    for (const p of pieces) {
      if (tempCur && tempCur.bytes + p.bytes <= maxBytes && (tempCur.files.has(p.path) || tempCur.files.size < maxFiles)) {
        tempCur.files.add(p.path);
        tempCur.bytes += p.bytes;
      } else {
        neededBatches += 1;
        tempCur = { files: new Set([p.path]), bytes: p.bytes };
      }
    }
    return batches.length + neededBatches <= maxBatches;
  };

  for (const chunk of ordered) {
    if (chunk.path.length > FIELD_LIMITS.path) {
      unassigned.push({ path: chunk.path, bytes: chunk.bytes, overLimit: true });
      continue;
    }
    const pieces = splitChunkForBatching(chunk, maxBytes);
    if (!pieces) {
      unassigned.push({ path: chunk.path, bytes: chunk.bytes, overLimit: true });
      continue;
    }
    if (!fitsNewBatch(pieces)) {
      unassigned.push({ path: chunk.path, bytes: chunk.bytes, overLimit: false });
      continue;
    }
    for (const p of pieces) {
      let cur = batches.at(-1);
      if (!cur || cur.bytes + p.bytes > maxBytes || (!cur.files.has(p.path) && cur.files.size >= maxFiles)) {
        cur = { index: batches.length + 1, files: new Set(), pieces: [], bytes: 0 };
        batches.push(cur);
      }
      cur.files.add(p.path);
      cur.pieces.push(p);
      cur.bytes += p.bytes;
    }
  }

  // Host assertion: every byte of an assigned batch is inlined in exactly one batch.
  const assignedBytesByPath = new Map();
  for (const b of batches) {
    for (const p of b.pieces) assignedBytesByPath.set(p.path, (assignedBytesByPath.get(p.path) ?? 0) + p.bytes);
  }
  for (const b of batches) {
    if (b.pieces.reduce((s, p) => s + p.bytes, 0) !== b.bytes) throw new Error('batch byte accounting mismatch');
  }

  return {
    batches: batches.map((b) => ({
      index: b.index,
      paths: [...b.files],
      pieces: b.pieces,
      bytes: b.bytes,
      diffText: b.pieces.map((p) => p.text).join(''),
    })),
    unassigned,
  };
}

const INCREMENTAL_DELTA_STATUSES = new Set(['modified', 'added', 'deleted']);

export function selectIncrementalScope({ priorState, mergeBaseSha, requirementsSha256, requirementsTruncated, isAncestor, ancestryUnavailable = false, deltaChunks, fullDiffPaths, fullChunks = [], blockerPaths = new Set(), deltaError = false }) {
  if (!priorState || priorState.schema_version !== 3) return { kind: 'full', reason: 'no prior v3 conclusion' };
  if (!['READY', 'CHANGES_REQUESTED'].includes(priorState.status)) return { kind: 'full', reason: 'prior state not concluded' };
  if (priorState.coverage?.kind !== 'full') return { kind: 'full', reason: 'prior coverage was partial' };
  if (fullScopeCountError(priorState)) return { kind: 'full', reason: 'prior full baseline file count inconsistent' };
  if (priorState.scope?.merge_base_sha !== mergeBaseSha) return { kind: 'full', reason: 'merge base changed' };
  if (priorState.scope?.requirements_sha256 !== requirementsSha256 || requirementsTruncated || priorState.scope?.requirements_truncated) {
    return { kind: 'full', reason: 'requirements changed or truncated' };
  }
  if (!isAncestor) return { kind: 'full', reason: ancestryUnavailable ? 'ancestry check unavailable' : 'prior HEAD is not an ancestor' };
  if (deltaError || !Array.isArray(deltaChunks) || deltaChunks.length === 0) return { kind: 'full', reason: 'delta unavailable or empty' };
  // Added and deleted files are ordinary follow-up fixes (a new test, a removed helper); a rename, or a delta file that is
  // not part of the PR's own diff against its merge base, still needs a full review.
  if (deltaChunks.some((c) => !INCREMENTAL_DELTA_STATUSES.has(c.status) || !fullDiffPaths.has(c.path) || c.path.length > FIELD_LIMITS.path)) {
    return { kind: 'full', reason: 'delta includes renamed or non-PR-diff changes' };
  }
  // Outstanding blockers outside the delta must still be assigned: add their full-PR diff chunks to the single batch,
  // or fall back to full review (never silently drop or leave them unassigned).
  const deltaPaths = new Set(deltaChunks.map((c) => c.path));
  const extraPaths = [...blockerPaths].filter((p) => !deltaPaths.has(p));
  const extraChunks = [];
  for (const p of extraPaths) {
    const chunks = fullChunks.filter((c) => c.path === p);
    if (chunks.length === 0) return { kind: 'full', reason: 'outstanding blocker path not in reviewable PR diff' };
    extraChunks.push(...chunks);
  }
  const chunks = [...deltaChunks, ...extraChunks];
  const packed = packBatches(chunks, { maxBatches: 1 });
  if (packed.unassigned.length > 0 || packed.batches.length !== 1) {
    return { kind: 'full', reason: extraChunks.length > 0 ? 'delta plus outstanding blocker files exceed one ordinary batch' : 'delta exceeds one ordinary batch' };
  }
  return { kind: 'incremental', reason: `eligible: ${deltaPaths.size} delta file(s), ${extraPaths.length} outstanding-blocker file(s) outside delta`, from_sha: priorState.head_sha, chunks, packed };
}

const sanitizeDisplayPath = (p) => String(p ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, DISPLAY_PATH_MAX);

export function computeCoverage({ scopeChunks, plannedBatches = [], startedBatches = [], batchOutcomes, preUnassigned, notExaminedPaths = [] }) {
  const bytesByPath = new Map(scopeChunks.map((c) => [c.path, c.bytes]));
  const bytesTotal = scopeChunks.reduce((s, c) => s + c.bytes, 0);

  const startedSet = new Set(startedBatches.map((b) => b.index));
  const unstartedPaths = new Set();
  const failedPathsSet = new Set();
  const usablePathsSet = new Set();

  let usableCount = 0;
  let partialCount = 0;
  let failedCount = 0;

  for (const batch of plannedBatches) {
    if (!startedSet.has(batch.index) || !batchOutcomes.has(batch.index)) {
      for (const p of batch.paths) unstartedPaths.add(p);
      continue;
    }
    const out = batchOutcomes.get(batch.index);
    if (out.usable) {
      usableCount += 1;
      if (out.partial) partialCount += 1;
      for (const p of batch.paths) usablePathsSet.add(p);
    } else {
      failedCount += 1;
      for (const p of batch.paths) failedPathsSet.add(p);
    }
  }

  // Partition every file in scopeChunks into exactly one bucket: failed > unassigned > assigned.
  const preMap = new Map(preUnassigned.map((u) => [u.path, u]));
  const failedSet = new Set();
  const unassignedList = [];
  const assignedSet = new Set();

  for (const c of scopeChunks) {
    if (failedPathsSet.has(c.path)) {
      failedSet.add(c.path);
    } else if (preMap.has(c.path) || unstartedPaths.has(c.path) || !usablePathsSet.has(c.path)) {
      const pre = preMap.get(c.path);
      unassignedList.push({ path: c.path, bytes: bytesByPath.get(c.path) ?? c.bytes, overLimit: Boolean(pre?.overLimit) });
    } else {
      assignedSet.add(c.path);
    }
  }

  const unassignedPathsSorted = [...unassignedList]
    .sort((a, b) => (Number(b.overLimit) - Number(a.overLimit)) || (b.bytes - a.bytes) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytesUnassigned = unassignedPathsSorted.reduce((s, u) => s + u.bytes, 0);
  const filesUnassigned = unassignedPathsSorted.length;
  const filesFailed = failedSet.size;
  const filesAssigned = assignedSet.size;
  const filesTotal = scopeChunks.length;
  const kind = (filesUnassigned === 0 && filesFailed === 0 && failedCount === 0 && partialCount === 0) ? 'full' : 'partial';

  return {
    batches: { total: usableCount + failedCount, usable: usableCount, partial: partialCount, failed: failedCount },
    coverage: {
      kind,
      files_total: filesTotal,
      files_assigned: filesAssigned,
      files_unassigned: filesUnassigned,
      files_failed: filesFailed,
      bytes_total: bytesTotal,
      bytes_unassigned: bytesUnassigned,
      unassigned_paths: unassignedPathsSorted.slice(0, MAX_UNASSIGNED_PATHS).map((u) => sanitizeDisplayPath(u.path)),
      failed_paths: [...failedSet].slice(0, MAX_FAILED_PATHS).map(sanitizeDisplayPath),
      not_examined_paths: [...new Set(notExaminedPaths)].slice(0, MAX_NOT_EXAMINED_PATHS).map(sanitizeDisplayPath),
    },
  };
}
