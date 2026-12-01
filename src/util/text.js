/** Text helpers: truncation, trimming of tool inputs/outputs, token estimates. */

/** Rough token estimate used for budgets (about 4 characters per token). */
export const CHARS_PER_TOKEN = 4;

/** @param {string} s */
export function estimateTokens(s) {
  return Math.ceil((s || '').length / CHARS_PER_TOKEN);
}

/**
 * Truncate keeping the head (and optionally the tail) of the text.
 * @param {string} s
 * @param {number} max maximum length of the result
 * @param {{ tail?: number }} [opts] characters to keep from the end
 */
export function truncate(s, max, opts = {}) {
  if (s == null) return '';
  s = String(s);
  if (max <= 0) return '';
  if (s.length <= max) return s;
  const omitted = (/** @type {number} */ n) => ` […${n} chars omitted…] `;
  // Reserve room for the longest possible marker so the result never
  // exceeds `max` characters.
  const room = max - omitted(s.length).length;
  if (room <= 8) return s.slice(0, max);
  const tail = Math.max(0, Math.min(opts.tail || 0, Math.floor(room / 2)));
  const headLen = room - tail;
  const marker = omitted(s.length - headLen - tail);
  return s.slice(0, headLen).trimEnd() + marker + (tail ? s.slice(s.length - tail).trimStart() : '');
}

/**
 * Single-line preview: collapses whitespace and truncates.
 * @param {string} s
 * @param {number} max
 */
export function oneLine(s, max) {
  const flat = String(s || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/**
 * Deep-trim a tool input object so huge arguments (file contents, patches)
 * do not bloat memory: long strings are truncated, deep/long structures cut.
 * @param {unknown} value
 * @param {number} [maxString]
 * @param {number} [depth]
 * @returns {any}
 */
export function trimValue(value, maxString = 800, depth = 4) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return truncate(value, maxString, { tail: Math.floor(maxString / 4) });
  if (depth <= 0) return Array.isArray(value) ? `[${value.length} items]` : '{…}';
  if (Array.isArray(value)) {
    const out = value.slice(0, 50).map((v) => trimValue(v, maxString, depth - 1));
    if (value.length > 50) out.push(`[…${value.length - 50} more]`);
    return out;
  }
  if (typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (n++ >= 40) break;
      out[k] = trimValue(v, maxString, depth - 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Normalise a tool input that may arrive as a JSON string.
 * @param {unknown} input
 * @returns {Record<string, any>}
 */
export function toInputObject(input) {
  if (input == null) return {};
  if (typeof input === 'string') {
    const t = input.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        const v = JSON.parse(t);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        return { value: v };
      } catch {
        /* fall through */
      }
    }
    return { input };
  }
  if (Array.isArray(input)) return { value: input };
  if (typeof input === 'object') return /** @type {Record<string, any>} */ (input);
  return { value: input };
}

/**
 * Collapse a tool output (string, content-block array or object) to text.
 * @param {unknown} out
 * @returns {string}
 */
export function outputToText(out) {
  if (out == null) return '';
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) {
    return out
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b === 'object') {
          if (typeof b.text === 'string') return b.text;
          if (b.type === 'image' || b.type === 'input_image') return '[image]';
          if (typeof b.content === 'string') return b.content;
          if (Array.isArray(b.content)) return outputToText(b.content);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof out === 'object') {
    const o = /** @type {Record<string, any>} */ (out);
    if (typeof o.output === 'string') return o.output;
    if (typeof o.text === 'string') return o.text;
    if (typeof o.content === 'string') return o.content;
    if (Array.isArray(o.content)) return outputToText(o.content);
    try {
      return JSON.stringify(o);
    } catch {
      return '';
    }
  }
  return String(out);
}

/**
 * Convert a timestamp (ISO string, epoch ms or epoch seconds) to ISO string.
 * @param {unknown} t
 * @returns {string|undefined}
 */
export function toIso(t) {
  if (t == null || t === '') return undefined;
  let d;
  if (typeof t === 'number') d = new Date(t < 1e12 ? t * 1000 : t);
  else if (typeof t === 'string' && /^\d+$/.test(t)) return toIso(Number(t));
  else d = new Date(/** @type {string} */ (t));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}
