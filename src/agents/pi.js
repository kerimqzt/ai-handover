/**
 * Pi coding agent sessions (`@earendil-works/pi-coding-agent`).
 *
 * Location: `$PI_CODING_AGENT_DIR/sessions/--<encoded cwd>--/<iso>_<id>.jsonl`
 * (agent dir defaults to `~/.pi/agent`). `PI_CODING_AGENT_SESSION_DIR`
 * switches to a flat directory filtered by the header `cwd`. Each file starts
 * with a `{type:"session"}` header followed by tree entries linked by
 * `id`/`parentId`; the active branch is the chain from the last entry back
 * to the root. See docs/formats.md.
 */
import path from 'node:path';
import { readJsonl, readFirstJsonLine } from '../util/jsonl.js';
import { homeDir, expandHome, readDirSafe, statSafe } from '../util/paths.js';
import { parseOptions, emptySession, finalizeSession } from '../schema.js';
import { makeToolCall, setToolOutput, capText, textOf, currentAssistant } from './common.js';
import { toIso } from '../util/text.js';
import { debug } from '../util/debug.js';

/** @typedef {import('../schema.js').SessionRef} SessionRef */
/** @typedef {import('../schema.js').Session} Session */
/** @typedef {import('../schema.js').Message} Message */

/** @param {NodeJS.ProcessEnv} env */
export function piAgentDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, env) : path.join(homeDir(env), '.pi', 'agent');
}

/**
 * Pi's per-cwd session directory name.
 * @param {string} cwd
 */
export function encodePiDir(cwd) {
  return `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/** @type {import('../schema.js').AgentParser} */
const pi = {
  name: 'pi',
  displayName: 'Pi',
  status: 'verified',

  async list(opts) {
    const env = opts.env || process.env;
    const flatDir = env.PI_CODING_AGENT_SESSION_DIR ? expandHome(env.PI_CODING_AGENT_SESSION_DIR, env) : null;
    const base = path.join(piAgentDir(env), 'sessions');
    /** @type {string[]} */
    const dirs = [];
    if (flatDir) dirs.push(flatDir);
    const ci = process.platform === 'win32' || process.platform === 'darwin';
    const fold = (/** @type {string} */ s) => (ci ? s.toLowerCase() : s);
    const exact = new Set([opts.cwd, opts.root].filter(Boolean).map((p) => fold(encodePiDir(/** @type {string} */ (p)))));
    const prefix = opts.root ? fold(encodePiDir(opts.root).slice(0, -2) + '-') : null;
    for (const d of await readDirSafe(base)) {
      if (!d.isDirectory()) continue;
      const n = fold(d.name);
      if (opts.all || exact.has(n) || (prefix && n.startsWith(prefix))) dirs.push(path.join(base, d.name));
    }
    /** @type {SessionRef[]} */
    const refs = [];
    for (const dir of dirs) {
      for (const f of await readDirSafe(dir)) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, f.name);
        const st = await statSafe(file);
        if (!st || st.size === 0) continue;
        const head = await readFirstJsonLine(file);
        if (!head || head.type !== 'session') continue;
        if (!opts.all && !opts.matches(head.cwd)) continue;
        refs.push({
          agent: 'pi',
          id: typeof head.id === 'string' ? head.id : f.name.replace(/\.jsonl$/, ''),
          file,
          cwd: typeof head.cwd === 'string' ? head.cwd : undefined,
          startedAt: toIso(head.timestamp),
          updatedAt: st.mtime.toISOString(),
        });
      }
    }
    return refs;
  },

  async read(refOrFile, options) {
    const file = typeof refOrFile === 'string' ? refOrFile : refOrFile.file;
    return parsePiFile(file, options);
  },

  ownsFile(file) {
    return /[\\/]sessions[\\/]--[^\\/]*--[\\/][^\\/]+\.jsonl$/.test(file);
  },
};

export default pi;

/**
 * @param {string} file
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Promise<Session>}
 */
export async function parsePiFile(file, options) {
  const o = parseOptions(options);
  const session = emptySession('pi', file);
  /** @type {any[]} */
  const entries = [];
  /** @type {Map<string, any>} */
  const byId = new Map();
  for await (const { value: r } of readJsonl(file)) {
    if (r.type === 'session') {
      if (typeof r.id === 'string') session.id = r.id;
      if (typeof r.cwd === 'string') session.cwd = r.cwd;
      session.startedAt = toIso(r.timestamp) || '';
      continue;
    }
    if (typeof r.type !== 'string') continue;
    entries.push(r);
    if (typeof r.id === 'string') byId.set(r.id, r);
  }

  // Active branch: walk parentId links back from the last entry. Version 1
  // files have no ids and are linear.
  let active = entries;
  const last = entries[entries.length - 1];
  if (last && typeof last.id === 'string') {
    const keep = new Set();
    let cur = last;
    let guard = 0;
    while (cur && guard++ < 1e6) {
      keep.add(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    active = entries.filter((e) => keep.has(e) || typeof e.id !== 'string');
  }

  /** @type {Message[]} */
  const messages = [];
  /** @type {Map<string, import('../schema.js').ToolCall>} */
  const calls = new Map();
  for (const e of active) {
    const ts = toIso(e.timestamp);
    if (e.type === 'session_info' && typeof e.name === 'string' && e.name.trim()) session.title = e.name.trim();
    else if (e.type === 'model_change' && typeof e.modelId === 'string') session.model = e.modelId;
    else if (e.type === 'compaction' && typeof e.summary === 'string') {
      messages.push({ role: 'system', text: capText(`Summary of the earlier conversation:\n${e.summary}`, o), timestamp: ts });
    } else if (e.type === 'message' && e.message && typeof e.message === 'object') {
      const m = e.message;
      const mts = toIso(m.timestamp) || ts;
      if (m.role === 'user') {
        const text = textOf(m.content).trim();
        if (text) messages.push({ role: 'user', text: capText(text, o), timestamp: mts });
      } else if (m.role === 'assistant') {
        if (typeof m.model === 'string' && m.model) session.model = m.model;
        const blocks = Array.isArray(m.content) ? m.content : [];
        /** @type {Message} */
        const msg = { role: 'assistant', text: capText(textOf(blocks.filter((b) => b && b.type === 'text')), o), timestamp: mts, toolCalls: [] };
        for (const b of blocks) {
          if (!b || b.type !== 'toolCall') continue;
          const tc = makeToolCall(b.name, b.arguments, o);
          msg.toolCalls?.push(tc);
          if (typeof b.id === 'string') calls.set(b.id, tc);
        }
        messages.push(msg);
        if ((m.stopReason === 'error' || m.stopReason === 'aborted') && (m.errorMessage || m.stopReason === 'aborted')) {
          messages.push({ role: 'system', text: m.stopReason === 'aborted' ? 'The user aborted the agent here.' : `Agent error: ${capText(String(m.errorMessage), { maxText: 500 })}`, timestamp: mts });
        }
      } else if (m.role === 'toolResult') {
        let tc = calls.get(m.toolCallId);
        if (!tc) {
          // Result without a known call (e.g. after compaction): keep it visible.
          tc = makeToolCall(m.toolName || 'tool', {}, o);
          const holder = currentAssistant(messages, mts);
          (holder.toolCalls = holder.toolCalls || []).push(tc);
        }
        setToolOutput(tc, m.content, o, m.isError === true);
      } else if (m.role === 'bashExecution' && typeof m.command === 'string') {
        // A command the user ran with "!" in the editor.
        const tc = makeToolCall('bash', { command: m.command }, o);
        setToolOutput(tc, m.output, o, typeof m.exitCode === 'number' && m.exitCode !== 0);
        messages.push({ role: 'user', text: `! ${m.command}`, timestamp: mts, toolCalls: [tc] });
      }
    }
  }
  session.messages = messages;
  if (!session.id) session.id = path.basename(file, '.jsonl').replace(/^.*_/, '');
  const st = await statSafe(file);
  debug('pi', `${path.basename(file)}: ${messages.length} messages`);
  return finalizeSession(session, { mtime: st?.mtime });
}
