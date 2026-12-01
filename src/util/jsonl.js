import fs from 'node:fs';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { debug } from './debug.js';

/**
 * Stream a JSONL file line by line. Broken lines are skipped (with a debug
 * note) instead of failing the whole file, so a partially written last line
 * of a live session never crashes a reader.
 *
 * @param {string} file
 * @returns {AsyncGenerator<{ value: any, line: number }>}
 */
export async function* readJsonl(file) {
  const input = openText(file);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let line = 0;
  try {
    for await (const raw of rl) {
      line++;
      const text = line === 1 ? stripBom(raw) : raw;
      if (!text.trim()) continue;
      let value;
      try {
        value = JSON.parse(text);
      } catch (err) {
        debug('jsonl', `${shortName(file)}:${line} skipped (invalid JSON: ${/** @type {Error} */ (err).message.slice(0, 80)})`);
        continue;
      }
      if (value === null || typeof value !== 'object') continue;
      yield { value, line };
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

/**
 * Read only the first non-empty JSON line of a file without loading the
 * whole file. Returns null when the line is missing or not valid JSON.
 *
 * @param {string} file
 * @param {number} [maxBytes] stop after this many bytes (header lines can be large)
 * @returns {Promise<any|null>}
 */
export async function readFirstJsonLine(file, maxBytes = 4 * 1024 * 1024) {
  let buf = '';
  /** @type {import('node:stream').Readable|undefined} */
  let input;
  try {
    input = openText(file);
    for await (const chunk of input) {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const lineText = stripBom(buf.slice(0, nl)).trim();
        buf = buf.slice(nl + 1);
        if (!lineText) continue;
        return safeParse(lineText);
      }
      if (buf.length > maxBytes) return null;
    }
    const rest = stripBom(buf).trim();
    return rest ? safeParse(rest) : null;
  } catch (err) {
    debug('jsonl', `${shortName(file)}: cannot read first line (${/** @type {Error} */ (err).message})`);
    return null;
  } finally {
    input?.destroy();
  }
}

/**
 * Open a text stream; transparently decompresses `.zst` files when the
 * runtime supports zstd (Node >= 22.15 / 23.8).
 * @param {string} file
 * @returns {import('node:stream').Readable}
 */
export function openText(file) {
  const raw = fs.createReadStream(file, { highWaterMark: 64 * 1024 });
  if (file.endsWith('.zst')) {
    // @ts-ignore - not in older @types/node
    const make = zlib.createZstdDecompress;
    if (typeof make !== 'function') {
      raw.destroy();
      throw new Error(`${shortName(file)} is zstd-compressed; reading it needs Node.js >= 22.15`);
    }
    const z = make();
    raw.on('error', (err) => z.destroy(err));
    z.on('close', () => raw.destroy());
    raw.pipe(z);
    z.setEncoding('utf8');
    return z;
  }
  raw.setEncoding('utf8');
  return raw;
}

/**
 * Read and parse a whole JSON file; returns null (with a debug note) on error.
 * @param {string} file
 * @returns {Promise<any|null>}
 */
export async function readJsonFile(file) {
  try {
    return JSON.parse(stripBom(await fs.promises.readFile(file, 'utf8')));
  } catch (err) {
    debug('json', `${shortName(file)}: skipped (${/** @type {Error} */ (err).message.slice(0, 80)})`);
    return null;
  }
}

/** @param {string} text */
function safeParse(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** @param {string} s */
function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** @param {string} file */
function shortName(file) {
  return file.split(/[\\/]/).slice(-2).join('/');
}
