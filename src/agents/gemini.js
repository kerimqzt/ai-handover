/**
 * Gemini CLI sessions.
 *
 * Location: `$GEMINI_CLI_HOME/.gemini/tmp/<project id>/chats/session-*.jsonl`
 * (home defaults to the OS home dir). `<project id>` is a short slug from
 * `~/.gemini/projects.json` (current versions) or the SHA-256 hex of the
 * project root (older versions). Older versions wrote one JSON document per
 * session (`session-*.json`); current versions append JSONL records with
 * `$set` / `$rewindTo` / `$patch` updates. See docs/formats.md.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonl, readJsonFile, readFirstJsonLine } from '../util/jsonl.js';
import { homeDir, expandHome, readDirSafe, statSafe } from '../util/paths.js';
import { parseOptions, emptySession, finalizeSession } from '../schema.js';
import { makeToolCall, setToolOutput, capText, textOf } from './common.js';
import { toIso } from '../util/text.js';
import { debug } from '../util/debug.js';

/** @typedef {import('../schema.js').SessionRef} SessionRef */
/** @typedef {import('../schema.js').Session} Session */
/** @typedef {import('../schema.js').Message} Message */

/** @param {NodeJS.ProcessEnv} env */
export function geminiDir(env = process.env) {
  const home = env.GEMINI_CLI_HOME ? expandHome(env.GEMINI_CLI_HOME, env) : homeDir(env);
  return path.join(home, '.gemini');
}

/**
 * Normalisation used by Gemini CLI's project registry: resolved path,
 * lower-cased on Windows only.
 * @param {string} p
 */
export function registryKey(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * Legacy per-project directory name: sha256 of the resolved project root.
 * @param {string} p
 */
export function projectHash(p) {
  return crypto.createHash('sha256').update(path.resolve(p)).digest('hex');
}

/**
 * Map of project-dir name -> project path, from projects.json and
 * `.project_root` marker files.
 * @param {string} gdir
 * @returns {Promise<Map<string, string>>}
 */
async function projectDirs(gdir) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const reg = await readJsonFile(path.join(gdir, 'projects.json'));
  if (reg && reg.projects && typeof reg.projects === 'object') {
    for (const [p, slug] of Object.entries(reg.projects)) if (typeof slug === 'string') map.set(slug, p);
  }
  for (const d of await readDirSafe(path.join(gdir, 'tmp'))) {
    if (!d.isDirectory() || map.has(d.name)) continue;
    try {
      const root = (await fs.promises.readFile(path.join(gdir, 'tmp', d.name, '.project_root'), 'utf8')).trim();
      if (root) map.set(d.name, root);
    } catch {
      /* no marker (legacy hash dir) */
    }
  }
  return map;
}

/** @type {import('../schema.js').AgentParser} */
const gemini = {
  name: 'gemini',
  displayName: 'Gemini CLI',
  status: 'verified',

  async list(opts) {
    const env = opts.env || process.env;
    const gdir = geminiDir(env);
    const tmp = path.join(gdir, 'tmp');
    const known = await projectDirs(gdir);
    /** @type {Map<string, string|undefined>} dir name -> project path */
    const dirs = new Map();
    if (opts.all) {
      for (const d of await readDirSafe(tmp)) if (d.isDirectory()) dirs.set(d.name, known.get(d.name));
    } else {
      for (const [name, p] of known) if (opts.matches(p)) dirs.set(name, p);
      for (const p of [opts.cwd, opts.root].filter(Boolean)) dirs.set(projectHash(/** @type {string} */ (p)), /** @type {string} */ (p));
    }
    /** @type {SessionRef[]} */
    const refs = [];
    for (const [name, projectPath] of dirs) {
      const chats = path.join(tmp, name, 'chats');
      for (const f of await readDirSafe(chats)) {
        if (!f.isFile() || !/^session-.*\.jsonl?$/.test(f.name)) continue;
        const file = path.join(chats, f.name);
        const st = await statSafe(file);
        if (!st || st.size === 0) continue;
        // JSONL files start with a metadata line holding the full session id.
        const head = f.name.endsWith('.jsonl') ? await readFirstJsonLine(file) : null;
        const id = head && typeof head.sessionId === 'string' ? head.sessionId : sessionIdFromName(f.name);
        /** @type {SessionRef} */
        const ref = { agent: 'gemini', id, file, updatedAt: st.mtime.toISOString() };
        if (head && head.startTime) ref.startedAt = toIso(head.startTime);
        if (projectPath) ref.cwd = projectPath;
        refs.push(ref);
      }
    }
    return dedupeLegacy(refs);
  },

  async read(refOrFile, options) {
    const file = typeof refOrFile === 'string' ? refOrFile : refOrFile.file;
    const s = await parseGeminiFile(file, options);
    if (!s.cwd && typeof refOrFile !== 'string' && refOrFile.cwd) s.cwd = refOrFile.cwd;
    if (!s.cwd) {
      const known = await projectDirs(path.resolve(file, '..', '..', '..', '..'));
      const p = known.get(path.basename(path.resolve(file, '..', '..')));
      if (p) s.cwd = p;
    }
    return s;
  },

  ownsFile(file) {
    return /[\\/]tmp[\\/][^\\/]+[\\/]chats[\\/]session-[^\\/]*\.jsonl?$/i.test(file);
  },
};

export default gemini;

/** @param {string} name */
function sessionIdFromName(name) {
  const m = /-([0-9a-f]{8})\.jsonl?$/i.exec(name);
  return m ? m[1] : name.replace(/\.jsonl?$/, '');
}

/**
 * When a legacy `.json` session was converted to `.jsonl` on resume, both
 * files stay on disk; keep only the newer one per base name.
 * @param {SessionRef[]} refs
 */
function dedupeLegacy(refs) {
  /** @type {Map<string, SessionRef>} */
  const best = new Map();
  for (const r of refs) {
    const key = r.file.replace(/\.jsonl?$/, '');
    const prev = best.get(key);
    if (!prev || r.file.endsWith('.jsonl') || r.updatedAt > prev.updatedAt) best.set(key, r);
  }
  return [...best.values()];
}

/**
 * Rebuild a ConversationRecord from a JSONL file (same rules as Gemini
 * CLI's record accumulator) or read a legacy JSON file.
 * @param {string} file
 */
export async function loadConversation(file) {
  if (!file.endsWith('.jsonl')) {
    const first = await readFirstJsonLine(file);
    // A legacy file is a single (possibly pretty-printed) JSON document.
    if (!first || !first.sessionId || Array.isArray(first.messages)) {
      const doc = await readJsonFile(file);
      if (doc && typeof doc === 'object') return { meta: doc, messages: Array.isArray(doc.messages) ? doc.messages : [] };
      return { meta: {}, messages: [] };
    }
  }
  /** @type {Record<string, any>} */
  const meta = {};
  /** @type {Map<string, any>} */
  let msgs = new Map();
  for await (const { value: r } of readJsonl(file)) {
    if (r.$rewindTo !== undefined) {
      if (typeof r.$rewindTo !== 'string') continue;
      const id = r.$rewindTo;
      if (!msgs.has(id)) msgs = new Map();
      else {
        const next = new Map();
        for (const [k, v] of msgs) {
          if (k === id) break;
          next.set(k, v);
        }
        msgs = next;
      }
      continue;
    }
    if (r.$set && typeof r.$set === 'object') {
      const { messages, ...rest } = r.$set;
      Object.assign(meta, rest);
      if (Array.isArray(messages)) {
        msgs = new Map();
        for (const m of messages) if (m && typeof m.id === 'string') msgs.set(m.id, m);
      }
      continue;
    }
    if (r.$patch && typeof r.$patch === 'object') {
      applyPatch(msgs, r.$patch);
      continue;
    }
    if (typeof r.id === 'string' && r.type !== undefined) {
      msgs.set(r.id, r);
      continue;
    }
    if (typeof r.sessionId === 'string' || typeof r.projectHash === 'string') Object.assign(meta, r);
  }
  return { meta, messages: [...msgs.values()] };
}

/**
 * @param {Map<string, any>} msgs
 * @param {any} p
 */
function applyPatch(msgs, p) {
  const updates = Array.isArray(p.updates) ? p.updates : p.id ? [p] : [];
  for (const u of updates) {
    const m = u && msgs.get(u.id);
    if (!m) continue;
    if (u.content !== undefined) m.content = u.content;
    if (Array.isArray(u.toolCalls) && Array.isArray(m.toolCalls)) {
      for (const tu of u.toolCalls) {
        const tc = m.toolCalls.find((t) => t && t.id === tu.id);
        if (tc) Object.assign(tc, tu);
      }
    }
  }
  if (Array.isArray(p.removeIds)) for (const id of p.removeIds) msgs.delete(id);
  if (Array.isArray(p.orderIds)) {
    for (const id of p.orderIds) {
      const m = msgs.get(id);
      if (m) {
        msgs.delete(id);
        msgs.set(id, m);
      }
    }
  }
}

/**
 * @param {string} file
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Promise<Session>}
 */
export async function parseGeminiFile(file, options) {
  const o = parseOptions(options);
  const session = emptySession('gemini', file);
  const { meta, messages: records } = await loadConversation(file);
  session.id = typeof meta.sessionId === 'string' ? meta.sessionId : sessionIdFromName(path.basename(file));
  session.startedAt = toIso(meta.startTime) || '';
  session.updatedAt = toIso(meta.lastUpdated) || '';
  if (typeof meta.summary === 'string') session.title = meta.summary;
  if (Array.isArray(meta.directories) && typeof meta.directories[0] === 'string') session.cwd = meta.directories[0];

  /** @type {Message[]} */
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const ts = toIso(r.timestamp);
    if (r.type === 'user') {
      const text = textOf(r.displayContent ?? r.content).trim();
      // Same filter as Gemini CLI's isIgnoredUserContent(): slash/help
      // commands and injected <session_context>/<hook_context> blocks.
      if (text && !/^(\/|\?|<session_context>|<hook_context>)/.test(text)) out.push({ role: 'user', text: capText(text, o), timestamp: ts });
    } else if (r.type === 'gemini') {
      if (typeof r.model === 'string' && r.model) session.model = r.model;
      /** @type {Message} */
      const m = { role: 'assistant', text: capText(textOf(r.content), o), timestamp: ts };
      if (Array.isArray(r.toolCalls) && r.toolCalls.length) {
        m.toolCalls = r.toolCalls
          .filter((t) => t && typeof t.name === 'string')
          .map((t) => {
            const tc = makeToolCall(t.name, t.args, o);
            setToolOutput(tc, toolResultText(t), o, t.status === 'error');
            return tc;
          });
      }
      out.push(m);
    } else if (r.type === 'error' || r.type === 'warning') {
      const text = textOf(r.content).trim();
      if (text) out.push({ role: 'system', text: capText(`${r.type === 'error' ? 'Error' : 'Warning'}: ${text}`, { maxText: 1000 }), timestamp: ts });
    }
  }
  session.messages = out;
  const st = await statSafe(file);
  debug('gemini', `${path.basename(file)}: ${out.length} messages`);
  return finalizeSession(session, { mtime: st?.mtime });
}

/**
 * Text of a tool call result: the display string when it is one, otherwise
 * the functionResponse output.
 * @param {any} t
 */
function toolResultText(t) {
  if (typeof t.resultDisplay === 'string' && t.resultDisplay.trim()) return t.resultDisplay;
  const parts = Array.isArray(t.result) ? t.result : t.result ? [t.result] : [];
  /** @type {string[]} */
  const texts = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const resp = p.functionResponse?.response;
    if (resp) {
      const v = resp.output ?? resp.error ?? resp.content ?? resp;
      texts.push(typeof v === 'string' ? v : JSON.stringify(v));
    } else if (typeof p.text === 'string') texts.push(p.text);
  }
  return texts.join('\n');
}
