/**
 * OpenCode sessions.
 *
 * Location: `$XDG_DATA_HOME/opencode` (default `~/.local/share/opencode`, on
 * Windows too). Since v1.2.0 sessions live in SQLite (`opencode.db`, or
 * `opencode-<channel>.db`; `OPENCODE_DB` overrides): v1.x uses the
 * `session` / `message` / `part` tables, v2.x uses `session_v2` /
 * `session_message` / `session_part`. Older installs kept JSON files under
 * `storage/session|message|part/`. SQLite needs `node:sqlite` (Node >= 22.13, or 22.5+ with --experimental-sqlite);
 * on older Node versions only the JSON layout is read. See docs/formats.md.
 */
import path from 'node:path';
import { readJsonFile } from '../util/jsonl.js';
import { xdgDataHome, readDirSafe, statSafe } from '../util/paths.js';
import { openReadOnly, loadSqlite, tableColumns } from '../util/sqlite.js';
import { parseOptions, emptySession, finalizeSession } from '../schema.js';
import { makeToolCall, setToolOutput, capText } from './common.js';
import { normStatus } from '../derive.js';
import { toIso } from '../util/text.js';
import { debug } from '../util/debug.js';

/** @typedef {import('../schema.js').SessionRef} SessionRef */
/** @typedef {import('../schema.js').Session} Session */
/** @typedef {import('../schema.js').Message} Message */

/** @param {NodeJS.ProcessEnv} env */
export function opencodeDataDir(env = process.env) {
  return path.join(xdgDataHome(env), 'opencode');
}

/**
 * Candidate database files.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string[]>}
 */
async function dbFiles(env) {
  const dir = opencodeDataDir(env);
  const override = env.OPENCODE_DB;
  if (override && override !== ':memory:') return [path.isAbsolute(override) ? override : path.join(dir, override)];
  return (await readDirSafe(dir)).filter((f) => f.isFile() && /^opencode(-[A-Za-z0-9._-]+)?\.db$/.test(f.name)).map((f) => path.join(dir, f.name));
}

let warnedNoSqlite = false;

/** @type {import('../schema.js').AgentParser & { notices: string[] }} */
const opencode = {
  name: 'opencode',
  displayName: 'OpenCode',
  status: 'verified',
  notices: [],

  async list(opts) {
    const env = opts.env || process.env;
    /** @type {Map<string, SessionRef>} */
    const byId = new Map();
    const add = (/** @type {SessionRef} */ ref) => {
      const prev = byId.get(ref.id);
      if (!prev || ref.updatedAt > prev.updatedAt) byId.set(ref.id, ref);
    };
    const files = await dbFiles(env);
    if (files.length && !(await loadSqlite())) {
      if (!warnedNoSqlite) {
        warnedNoSqlite = true;
        opencode.notices.push(`OpenCode stores sessions in SQLite; reading them needs Node.js >= 22.13 (running ${process.version}).`);
      }
    } else {
      for (const dbFile of files) {
        const db = await openReadOnly(dbFile);
        if (!db) continue;
        try {
          for (const ref of listDb(db, dbFile, opts)) add(ref);
        } catch (err) {
          debug('opencode', `${path.basename(dbFile)}: ${/** @type {Error} */ (err).message}`);
        } finally {
          db.close();
        }
      }
    }
    for (const ref of await listLegacy(opencodeDataDir(env), opts)) if (!byId.has(ref.id)) add(ref);
    return [...byId.values()];
  },

  async read(refOrFile, options) {
    const file = typeof refOrFile === 'string' ? refOrFile : refOrFile.file;
    const hash = file.lastIndexOf('#');
    if (hash > 0 && /\.db$/i.test(file.slice(0, hash))) {
      const dbFile = file.slice(0, hash);
      const id = file.slice(hash + 1);
      const db = await openReadOnly(dbFile);
      if (!db) throw new Error(`Cannot open OpenCode database ${dbFile}${(await loadSqlite()) ? '' : ' (needs Node.js >= 22.13)'}`);
      try {
        return readDbSession(db, dbFile, id, options);
      } finally {
        db.close();
      }
    }
    return readLegacySession(file, options);
  },

  ownsFile(file) {
    return /opencode[^\\/]*\.db#/.test(file) || /[\\/]storage[\\/]session[\\/][^\\/]+[\\/]ses_[^\\/]+\.json$/.test(file);
  },
};

export default opencode;

/**
 * @param {any} db
 * @param {string} dbFile
 * @param {any} opts
 * @returns {SessionRef[]}
 */
function listDb(db, dbFile, opts) {
  /** @type {SessionRef[]} */
  const refs = [];
  const seen = new Set();
  for (const table of ['session_v2', 'session']) {
    const cols = tableColumns(db, table);
    if (!cols.has('id') || !cols.has('directory')) continue;
    const select = ['id', 'directory', cols.has('title') ? 'title' : 'NULL AS title', cols.has('time_created') ? 'time_created' : 'NULL AS time_created', cols.has('time_updated') ? 'time_updated' : 'NULL AS time_updated'];
    const where = cols.has('parent_id') ? 'WHERE parent_id IS NULL' : '';
    for (const r of db.prepare(`SELECT ${select.join(', ')} FROM ${table} ${where}`).all()) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      if (!opts.all && !opts.matches(r.directory)) continue;
      refs.push({
        agent: 'opencode',
        id: r.id,
        file: `${dbFile}#${r.id}`,
        cwd: r.directory,
        title: r.title || undefined,
        startedAt: toIso(r.time_created),
        updatedAt: toIso(r.time_updated) || toIso(r.time_created) || new Date(0).toISOString(),
      });
    }
  }
  return refs;
}

/**
 * @param {any} db
 * @param {string} dbFile
 * @param {string} id
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Session}
 */
function readDbSession(db, dbFile, id, options) {
  const o = parseOptions(options);
  const session = emptySession('opencode', `${dbFile}#${id}`);
  const v2 = tableColumns(db, 'session_v2').has('id') && db.prepare('SELECT 1 AS x FROM session_v2 WHERE id = ?').get(id);
  const row = db.prepare(`SELECT * FROM ${v2 ? 'session_v2' : 'session'} WHERE id = ?`).get(id);
  if (!row) throw new Error(`OpenCode session ${id} not found in ${path.basename(dbFile)}`);
  session.id = row.id;
  session.cwd = row.directory || '';
  if (row.title) session.title = row.title;
  session.startedAt = toIso(row.time_created) || '';
  session.updatedAt = toIso(row.time_updated) || '';
  const model = safeJson(row.model);
  if (model && typeof model.id === 'string') session.model = model.id;

  session.messages = v2 ? readV2Messages(db, id, o, session) : readV1Messages(db, id, o, session);

  if (tableColumns(db, 'todo').has('session_id')) {
    try {
      session.todos = db
        .prepare('SELECT content, status FROM todo WHERE session_id = ? ORDER BY position')
        .all(id)
        .map((/** @type {any} */ t) => ({ text: String(t.content), status: normStatus(t.status) }));
    } catch (err) {
      debug('opencode', `todo: ${/** @type {Error} */ (err).message}`);
    }
  }
  return finalizeSession(session);
}

/**
 * v1.x tables: message.data = MessageV2.Info, part.data = Part (ids stripped).
 * @param {any} db
 * @param {string} id
 * @param {ReturnType<typeof parseOptions>} o
 * @param {Session} session
 */
function readV1Messages(db, id, o, session) {
  const msgs = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id').all(id);
  /** @type {Map<string, any[]>} */
  const parts = new Map();
  for (const p of db.prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id').all(id)) {
    const d = safeJson(p.data);
    if (!d) continue;
    if (!parts.has(p.message_id)) parts.set(p.message_id, []);
    parts.get(p.message_id)?.push(d);
  }
  return convertV1(
    msgs.map((/** @type {any} */ m) => ({ info: { ...(safeJson(m.data) || {}), _created: m.time_created }, parts: parts.get(m.id) || [] })),
    o,
    session,
  );
}

/**
 * Shared converter for the v1 SQLite rows and the legacy JSON files.
 * @param {{ info: any, parts: any[] }[]} rows
 * @param {ReturnType<typeof parseOptions>} o
 * @param {Session} session
 * @returns {Message[]}
 */
function convertV1(rows, o, session) {
  /** @type {Message[]} */
  const out = [];
  for (const { info, parts } of rows) {
    const ts = toIso(info.time?.created ?? info._created);
    if (info.role === 'user') {
      const text = parts
        .filter((p) => p.type === 'text' && !p.synthetic && !p.ignored && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      const files = parts.filter((p) => p.type === 'file').map((p) => `[attached: ${p.filename || p.url || 'file'}]`);
      const full = [text, ...files].filter(Boolean).join('\n');
      if (full) out.push({ role: 'user', text: capText(full, o), timestamp: ts });
    } else if (info.role === 'assistant') {
      if (typeof info.modelID === 'string') session.model = info.modelID;
      if (!session.cwd && info.path && typeof info.path.cwd === 'string') session.cwd = info.path.cwd;
      /** @type {Message} */
      const m = { role: 'assistant', text: '', timestamp: ts, toolCalls: [] };
      const texts = [];
      for (const p of parts) {
        if (p.type === 'text' && typeof p.text === 'string' && !p.synthetic) texts.push(p.text);
        else if (p.type === 'tool' && typeof p.tool === 'string') {
          const st = p.state || {};
          const tc = makeToolCall(p.tool, st.input, o);
          setToolOutput(tc, st.status === 'error' ? st.error : st.output, o, st.status === 'error');
          m.toolCalls?.push(tc);
        }
      }
      m.text = capText(texts.join('\n'), o);
      out.push(m);
      if (info.error && !/abort/i.test(String(info.error.name))) {
        const msg = info.error.data?.message || info.error.name;
        if (msg) out.push({ role: 'system', text: `Agent error: ${capText(String(msg), { maxText: 500 })}`, timestamp: ts });
      } else if (info.error) out.push({ role: 'system', text: 'The user aborted the agent here.', timestamp: ts });
    }
  }
  return out;
}

/**
 * v2.x tables: session_message (ordered by seq) + session_part (assistant
 * content, ordered by ordinal), following OpenCode's `withParts` reader.
 * @param {any} db
 * @param {string} id
 * @param {ReturnType<typeof parseOptions>} o
 * @param {Session} session
 * @returns {Message[]}
 */
function readV2Messages(db, id, o, session) {
  /** @type {Map<string, any[]>} */
  const parts = new Map();
  if (tableColumns(db, 'session_part').has('message_id')) {
    for (const p of db.prepare('SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal').all(id)) {
      const d = safeJson(p.data);
      if (!d) continue;
      if (!parts.has(p.message_id)) parts.set(p.message_id, []);
      parts.get(p.message_id)?.push(d);
    }
  }
  /** @type {Message[]} */
  const out = [];
  for (const row of db.prepare('SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq').all(id)) {
    const d = safeJson(row.data) || {};
    const ts = toIso(d.time?.created ?? row.time_created);
    if (row.type === 'user') {
      const files = Array.isArray(d.files) ? d.files.map((f) => `[attached: ${f?.name || f?.uri || 'file'}]`) : [];
      const text = [typeof d.text === 'string' ? d.text.trim() : '', ...files].filter(Boolean).join('\n');
      if (text) out.push({ role: 'user', text: capText(text, o), timestamp: ts });
    } else if (row.type === 'assistant') {
      if (d.model && typeof d.model.id === 'string') session.model = d.model.id;
      const content = [...(parts.get(row.id) || []), ...(Array.isArray(d.content) ? d.content : [])];
      /** @type {Message} */
      const m = { role: 'assistant', text: '', timestamp: ts, toolCalls: [] };
      const texts = [];
      for (const c of content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
        else if (c.type === 'tool' && typeof c.name === 'string') {
          const st = c.state || {};
          const tc = makeToolCall(c.name, typeof st.input === 'string' ? st.input : st.input || {}, o);
          setToolOutput(tc, st.status === 'error' ? st.error ?? st.content : st.content, o, st.status === 'error');
          m.toolCalls?.push(tc);
        }
      }
      m.text = capText(texts.join('\n'), o);
      out.push(m);
      if (d.error) {
        const msg = typeof d.error === 'string' ? d.error : d.error.message || d.error.data?.message || d.error.name;
        if (msg) out.push({ role: 'system', text: `Agent error: ${capText(String(msg), { maxText: 500 })}`, timestamp: ts });
      }
    } else if (row.type === 'shell' && typeof d.command === 'string') {
      const tc = makeToolCall('shell', { command: d.command }, o);
      setToolOutput(tc, d.output && typeof d.output === 'object' ? d.output.output : d.output, o, typeof d.exit === 'number' && d.exit !== 0);
      out.push({ role: 'user', text: `! ${d.command}`, timestamp: ts, toolCalls: [tc] });
    } else if (row.type === 'compaction' && typeof d.summary === 'string' && d.summary.trim()) {
      out.push({ role: 'system', text: capText(`Summary of the earlier conversation:\n${d.summary}`, o), timestamp: ts });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Legacy JSON layout (OpenCode < 1.2.0)

/**
 * @param {string} dataDir
 * @param {any} opts
 * @returns {Promise<SessionRef[]>}
 */
async function listLegacy(dataDir, opts) {
  const base = path.join(dataDir, 'storage', 'session');
  /** @type {SessionRef[]} */
  const refs = [];
  for (const proj of await readDirSafe(base)) {
    if (!proj.isDirectory()) continue;
    for (const f of await readDirSafe(path.join(base, proj.name))) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const file = path.join(base, proj.name, f.name);
      const info = await readJsonFile(file);
      if (!info || typeof info.id !== 'string' || info.parentID) continue;
      if (!opts.all && !opts.matches(info.directory)) continue;
      refs.push({
        agent: 'opencode',
        id: info.id,
        file,
        cwd: info.directory,
        title: info.title || undefined,
        startedAt: toIso(info.time?.created),
        updatedAt: toIso(info.time?.updated) || toIso(info.time?.created) || new Date(0).toISOString(),
      });
    }
  }
  return refs;
}

/**
 * @param {string} file  storage/session/<project>/<session>.json
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Promise<Session>}
 */
async function readLegacySession(file, options) {
  const o = parseOptions(options);
  const info = await readJsonFile(file);
  if (!info || typeof info.id !== 'string') throw new Error(`Not an OpenCode session file: ${file}`);
  const storage = path.resolve(file, '..', '..', '..');
  const session = emptySession('opencode', file);
  session.id = info.id;
  session.cwd = info.directory || '';
  if (info.title) session.title = info.title;
  session.startedAt = toIso(info.time?.created) || '';
  session.updatedAt = toIso(info.time?.updated) || '';
  const msgDir = path.join(storage, 'message', info.id);
  const msgFiles = (await readDirSafe(msgDir)).filter((f) => f.isFile() && f.name.endsWith('.json')).map((f) => f.name).sort();
  const rows = [];
  for (const name of msgFiles) {
    const m = await readJsonFile(path.join(msgDir, name));
    if (!m || typeof m.id !== 'string') continue;
    const partDir = path.join(storage, 'part', m.id);
    const partFiles = (await readDirSafe(partDir)).filter((f) => f.isFile() && f.name.endsWith('.json')).map((f) => f.name).sort();
    const parts = [];
    for (const pn of partFiles) {
      const p = await readJsonFile(path.join(partDir, pn));
      if (p) parts.push(p);
    }
    rows.push({ info: m, parts });
  }
  rows.sort((a, b) => (a.info.time?.created ?? 0) - (b.info.time?.created ?? 0) || String(a.info.id).localeCompare(String(b.info.id)));
  session.messages = convertV1(rows, o, session);
  const todo = await readJsonFile(path.join(storage, 'todo', `${info.id}.json`));
  if (Array.isArray(todo)) {
    session.todos = todo
      .filter((t) => t && typeof t === 'object')
      .map((t) => ({ text: String(t.content ?? ''), status: normStatus(t.status) }))
      .filter((t) => t.text);
  }
  const st = await statSafe(file);
  return finalizeSession(session, { mtime: st?.mtime });
}

/** @param {unknown} s */
function safeJson(s) {
  if (s == null) return null;
  if (typeof s === 'object') return s;
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
}

