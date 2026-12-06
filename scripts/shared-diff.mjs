// Pure diff and ignore helpers shared between legacy and Lite review paths.

export const DEFAULT_IGNORE = ['*.png', '*.jpg', '*.jpeg', '*.gif', '*.ico', '*.icns', '*.pdf', '*.woff', '*.woff2', '*.ttf', '*.otf'];

export function parseIgnorePatterns(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#') && line.length <= 200).slice(0, 200);
}

function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') { i += 1; source += '(?:.*/)?'; } else source += '.*';
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return source;
}

// gitignore-like: a trailing slash matches a directory anywhere; a pattern with no slash
// matches a file name anywhere; otherwise it is anchored at the repository root.
export function matchesIgnore(path, patterns) {
  return patterns.some((raw) => {
    let pattern = raw.replace(/^\//, '');
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = raw.startsWith('/') || pattern.includes('/');
    const prefix = anchored ? '^' : '^(?:.*/)?';
    return new RegExp(`${prefix}${globToRegExp(pattern)}${dirOnly ? '/.*' : '(?:/.*)?'}$`, 'i').test(path);
  });
}

// Git quotes non-ASCII and control characters with C-style byte escapes by default.
// Decode name-only output and diff headers to the same UTF-8 repository paths.
export function decodeGitPath(path) {
  if (!path.startsWith('"')) return path;
  if (!path.endsWith('"')) throw new Error('Malformed Git-quoted path: unterminated quote');
  const bytes = [];
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 1; i < path.length - 1; i += 1) {
    if (path[i] !== '\\') {
      const codePoint = path.codePointAt(i);
      bytes.push(...Buffer.from(String.fromCodePoint(codePoint)));
      if (codePoint > 0xffff) i += 1;
      continue;
    }
    const escape = path[++i];
    if (escape === undefined || i >= path.length - 1) throw new Error('Malformed Git-quoted path: dangling escape');
    if (/^[0-7]$/.test(escape)) {
      const octal = path.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(octal) || i + 2 >= path.length - 1) throw new Error('Malformed Git-quoted path: invalid octal escape');
      bytes.push(parseInt(octal, 8));
      i += 2;
    } else if (Object.hasOwn(escapes, escape)) {
      bytes.push(escapes[escape]);
    } else {
      throw new Error(`Malformed Git-quoted path: unknown escape \\${escape}`);
    }
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
}

function parseDiffHeaderPath(line, followingLines = []) {
  const match = line.match(/^diff --git (?:"a\/((?:\\.|[^"\\])*)"|a\/(.+)) (?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))$/);
  if (!match) throw new Error(`Cannot parse Git diff header: ${line.slice(0, 300)}`);
  if (match[3] !== undefined) return decodeGitPath(`"${match[3]}"`);
  if (match[1] !== undefined) return match[4];

  const body = line.slice('diff --git a/'.length);
  const candidates = [];
  let position = -1;
  while ((position = body.indexOf(' b/', position + 1)) !== -1) {
    const source = body.slice(0, position);
    const destination = body.slice(position + 3);
    if (!source || !destination) continue;
    if (source === destination) return destination;
    candidates.push(destination);
  }
  if (candidates.length === 1) return candidates[0];
  const metadata = followingLines.find((entry) => entry.startsWith('rename to ') || entry.startsWith('copy to '));
  if (metadata) return decodeGitPath(metadata.slice(metadata.indexOf(' to ') + 4));
  throw new Error(`Cannot disambiguate Git diff header: ${line.slice(0, 300)}`);
}

// One entry per `diff --git` block: { path, text, bytes, status, startLine, endLine }.
export function splitDiffByFile(diffText) {
  const chunks = [];
  let current = null;
  const all = String(diffText ?? '').split('\n');
  if (all.at(-1) === '') all.pop();
  all.forEach((line, index) => {
    if (line.startsWith('diff --git ')) {
      current = { lines: [line], startLine: index + 1 };
      chunks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  });
  return chunks.map((c) => {
    const path = parseDiffHeaderPath(c.lines[0], c.lines.slice(1));
    const joined = c.lines.join('\n');
    const text = `${joined}\n`;
    const hunk = c.lines.findIndex((l, i) => i > 0 && l.startsWith('@@'));
    const header = c.lines.slice(1, hunk < 0 ? c.lines.length : hunk);
    const status = header.some((l) => l.startsWith('deleted file mode')) ? 'deleted'
      : header.some((l) => l.startsWith('new file mode')) ? 'added'
        : header.some((l) => l.startsWith('rename from ')) ? 'renamed' : 'modified';
    return { path, text, bytes: Buffer.byteLength(text, 'utf8'), status, startLine: c.startLine, endLine: c.startLine + c.lines.length - 1 };
  });
}

export function assertDiffCoverage(files, chunks) {
  const present = new Set(chunks.map((chunk) => chunk.path));
  const missing = [...new Set(files)].filter((file) => !present.has(file));
  if (missing.length) {
    throw new Error(`Missing Git diff block for ${missing.length} changed file(s): ${missing.slice(0, 5).join(', ')}; refusing incomplete review`);
  }
}
