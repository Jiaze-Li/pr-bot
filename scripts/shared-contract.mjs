// Shared wire constants and pure comment/text helpers used by both v2 and v3 contracts.

export const MARKER = '<!-- agent-delivery:v1 -->';
export const STATUS_CONTEXT = 'claude-review-bot/review';
export const BOT_LOGIN = 'jiaze-claude-review-bot[bot]';
export const MAX_FINDINGS = 40;
export const MAX_COMMENT_CHARS = 60000;
export const SEVERITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);

export const normalizeLogin = (login) => String(login ?? '').replace(/\[bot\]$/i, '').toLowerCase();
export const sameRepo = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
export const safeText = (value, max) => String(value ?? '').replace(/<!--/g, '<\u200b!--').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').slice(0, max);

export function parseComment(body) {
  if (typeof body !== 'string') return null;
  const text = body.replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith(MARKER)) return null;
  const match = /^\s*```json\r?\n([\s\S]*?)\r?\n```/.exec(text.slice(MARKER.length));
  if (!match) return { error: 'marker is not followed by a JSON code block' };
  try { return { value: JSON.parse(match[1]) }; } catch { return { error: 'state JSON does not parse' }; }
}
