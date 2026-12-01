import fs from 'node:fs';
import path from 'node:path';
import { parsers } from './agents/index.js';
import { AGENT_NAMES } from './schema.js';
import { projectMatcher } from './util/paths.js';
import { readFirstJsonLine, readJsonFile } from './util/jsonl.js';
import { debug } from './util/debug.js';

/** @typedef {import('./schema.js').AgentName} AgentName */
/** @typedef {import('./schema.js').SessionRef} SessionRef */
/** @typedef {import('./schema.js').Session} Session */

/**
 * @typedef {object} ListOptions
 * @property {string} [cwd]               Project directory (default: process.cwd()).
 * @property {boolean} [all]              Sessions from every directory, not just this project.
 * @property {AgentName|AgentName[]} [agent] Only these agents.
 * @property {AgentName[]} [exclude]      Skip these agents.
 * @property {NodeJS.ProcessEnv} [env]    Environment for resolving agent homes (default: process.env).
 * @property {string[]} [notices]         Receives human-readable notices (e.g. "needs Node 22.13").
 */

/**
 * @param {AgentName|AgentName[]|undefined} agent
 * @returns {AgentName[]}
 */
function selectAgents(agent) {
  if (!agent) return [...AGENT_NAMES];
  const list = Array.isArray(agent) ? agent : [agent];
  for (const a of list) if (!AGENT_NAMES.includes(a)) throw new Error(`Unknown agent "${a}". Expected one of: ${AGENT_NAMES.join(', ')}`);
  return list;
}

/**
 * Discover sessions, newest first. Only cheap metadata is read (no full
 * parse), so this is fast even with many large sessions.
 * @param {ListOptions} [opts]
 * @returns {Promise<SessionRef[]>}
 */
export async function listSessions(opts = {}) {
  const env = opts.env || process.env;
  const m = projectMatcher(opts.cwd || process.cwd());
  const agents = selectAgents(opts.agent).filter((a) => !(opts.exclude || []).includes(a));
  const results = await Promise.all(
    agents.map(async (a) => {
      const p = parsers[a];
      try {
        const refs = await p.list({ cwd: m.cwd, root: m.root, all: !!opts.all, env, matches: m.matches });
        const n = /** @type {any} */ (p).notices;
        if (opts.notices && Array.isArray(n)) opts.notices.push(...n.splice(0));
        return refs;
      } catch (err) {
        debug(a, `list failed: ${/** @type {Error} */ (err).message}`);
        return [];
      }
    }),
  );
  // The same session can be found twice (e.g. Gemini CLI copies legacy hash
  // folders to slug folders); keep the newest copy, preferring one with a cwd.
  /** @type {Map<string, SessionRef>} */
  const unique = new Map();
  for (const ref of results.flat()) {
    const key = `${ref.agent}\u0000${ref.id}`;
    const prev = unique.get(key);
    if (!prev || (ref.updatedAt || '') > (prev.updatedAt || '') || ((ref.updatedAt || '') === (prev.updatedAt || '') && !prev.cwd && ref.cwd)) unique.set(key, ref);
  }
  return [...unique.values()].sort((x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || ''));
}

/**
 * Guess which agent wrote a session file.
 * @param {string} file
 * @returns {Promise<AgentName|null>}
 */
export async function detectAgent(file) {
  if (/\.db#/.test(file)) return 'opencode';
  const head = await readFirstJsonLine(file).catch(() => null);
  if (head) {
    if (head.type === 'session_meta' || (head.payload && typeof head.type === 'string' && 'timestamp' in head)) return 'codex';
    if (head.type === 'session' && 'cwd' in head) return 'pi';
    if (typeof head.projectHash === 'string') return 'gemini';
    if (typeof head.sessionId === 'string' || 'parentUuid' in head || head.type === 'summary' || head.type === 'file-history-snapshot') return 'claude';
    if (typeof head.id === 'string' && head.id.startsWith('ses_')) return 'opencode';
  } else if (/\.json$/i.test(file)) {
    // Pretty-printed single JSON documents (older Gemini CLI, OpenCode storage).
    const doc = await readJsonFile(file);
    if (doc && typeof doc.projectHash === 'string') return 'gemini';
    if (doc && typeof doc.id === 'string' && doc.id.startsWith('ses_')) return 'opencode';
  }
  for (const a of AGENT_NAMES) {
    const own = parsers[a].ownsFile;
    if (own && own(file)) return a;
  }
  return null;
}

/**
 * Parse one session completely.
 * @param {SessionRef|string} fileOrId  A SessionRef from listSessions, a file path, or a session id (prefix).
 * @param {ListOptions & import('./schema.js').ParseOptions} [opts]
 * @returns {Promise<Session>}
 */
export async function readSession(fileOrId, opts = {}) {
  if (typeof fileOrId === 'object' && fileOrId) {
    return parsers[fileOrId.agent].read(fileOrId, opts);
  }
  const s = String(fileOrId || '');
  if (!s) throw new Error('readSession: expected a session ref, file path or id');
  const looksLikePath = /[\\/]/.test(s) || /\.(jsonl?|jsonl\.zst|db)(#.*)?$/.test(s);
  if (looksLikePath) {
    const plain = s.replace(/#[^\\/]*$/, '');
    if (!fs.existsSync(plain)) throw new Error(`File not found: ${plain}`);
    const agent = (opts.agent && !Array.isArray(opts.agent) ? opts.agent : null) || (await detectAgent(s));
    if (!agent) throw new Error(`Cannot tell which agent wrote ${path.basename(plain)}`);
    return parsers[agent].read(path.resolve(plain) + s.slice(plain.length), opts);
  }
  const ref = await findSession(s, opts);
  if (!ref) throw new Error(`No session found with id "${s}"`);
  return parsers[ref.agent].read(ref, opts);
}

/**
 * Find a session by id or id prefix: first in this project, then everywhere.
 * @param {string} id
 * @param {ListOptions} [opts]
 * @returns {Promise<SessionRef|null>}
 */
export async function findSession(id, opts = {}) {
  const needle = id.toLowerCase().replace(/^ses_/, '');
  // OpenCode ids carry a "ses_" prefix that `list` does not show.
  const key = (/** @type {SessionRef} */ r) => r.id.toLowerCase().replace(/^ses_/, '');
  for (const all of opts.all ? [true] : [false, true]) {
    const refs = await listSessions({ ...opts, all });
    const exact = refs.find((r) => key(r) === needle);
    if (exact) return exact;
    const pref = refs.filter((r) => key(r).startsWith(needle));
    if (pref.length === 1) return pref[0];
    if (pref.length > 1) throw new Error(`Session id "${id}" is ambiguous (${pref.length} matches); use more characters.`);
  }
  return null;
}
