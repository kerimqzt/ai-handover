/**
 * OpenAI Codex CLI sessions ("rollouts").
 *
 * Location: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`
 * (CODEX_HOME defaults to `~/.codex`). Each line is
 * `{timestamp, type, payload}` where type is `session_meta`, `response_item`,
 * `event_msg`, `turn_context` or `compacted` (newer versions add more, which
 * are ignored). Session titles come from `$CODEX_HOME/session_index.jsonl`.
 * See docs/formats.md.
 */
import path from 'node:path';
import { readJsonl, readFirstJsonLine } from '../util/jsonl.js';
import { homeDir, expandHome, readDirSafe, statSafe } from '../util/paths.js';
import { parseOptions, emptySession, finalizeSession } from '../schema.js';
import { makeToolCall, setToolOutput, capText, currentAssistant } from './common.js';
import { filesFromToolCall, commandFromToolCall } from '../derive.js';
import { toIso } from '../util/text.js';
import { debug } from '../util/debug.js';

/** @typedef {import('../schema.js').SessionRef} SessionRef */
/** @typedef {import('../schema.js').Session} Session */
/** @typedef {import('../schema.js').Message} Message */
/** @typedef {import('../schema.js').ToolCall} ToolCall */

/** @param {NodeJS.ProcessEnv} env */
export function codexHome(env = process.env) {
  return env.CODEX_HOME ? expandHome(env.CODEX_HOME, env) : path.join(homeDir(env), '.codex');
}

/**
 * Recursively collect rollout files under sessions/ (YYYY/MM/DD layout, but
 * any depth is accepted).
 * @param {string} dir
 * @param {string[]} out
 * @param {number} depth
 */
async function collectRollouts(dir, out, depth = 0) {
  if (depth > 5) return out;
  for (const e of await readDirSafe(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await collectRollouts(p, out, depth + 1);
    else if (e.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * Thread names from session_index.jsonl (last entry per id wins).
 * @param {string} home
 * @returns {Promise<Map<string, string>>}
 */
async function threadNames(home) {
  /** @type {Map<string, string>} */
  const names = new Map();
  const file = path.join(home, 'session_index.jsonl');
  if (!(await statSafe(file))) return names;
  for await (const { value: r } of readJsonl(file)) {
    if (typeof r.id === 'string' && typeof r.thread_name === 'string' && r.thread_name.trim()) names.set(r.id, r.thread_name.trim());
  }
  return names;
}

/** @param {string} name */
function idFromName(name) {
  // rollout-<ts>-<thread uuid>.jsonl or rollout-<ts>-<thread uuid>_<rollout id>.jsonl
  const m = /\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(name);
  return m ? m[1] : name.replace(/\.jsonl(\.zst)?$/, '');
}

/** @type {import('../schema.js').AgentParser} */
const codex = {
  name: 'codex',
  displayName: 'Codex CLI',
  status: 'verified',

  async list(opts) {
    const env = opts.env || process.env;
    const home = codexHome(env);
    const files = await collectRollouts(path.join(home, 'sessions'), []);
    const names = await threadNames(home);
    /** @type {SessionRef[]} */
    const refs = [];
    for (const file of files) {
      const st = await statSafe(file);
      if (!st || st.size === 0) continue;
      const head = await readFirstJsonLine(file);
      const meta = head && head.type === 'session_meta' ? head.payload || {} : head || {};
      const cwd = typeof meta.cwd === 'string' ? meta.cwd : undefined;
      if (!opts.all && !opts.matches(cwd)) continue;
      const id = typeof meta.id === 'string' ? meta.id : idFromName(path.basename(file));
      refs.push({ agent: 'codex', id, file, cwd, title: names.get(id), startedAt: toIso(meta.timestamp), updatedAt: st.mtime.toISOString() });
    }
    return refs;
  },

  async read(refOrFile, options) {
    const file = typeof refOrFile === 'string' ? refOrFile : refOrFile.file;
    const s = await parseCodexFile(file, options);
    if (!s.title) {
      const home = path.resolve(file, '..', '..', '..', '..', '..');
      const t = (await threadNames(home)).get(s.id);
      if (t) s.title = t;
    }
    return s;
  },

  ownsFile(file) {
    return /[\\/]rollout-[^\\/]*\.jsonl(\.zst)?$/.test(file);
  },
};

export default codex;

/** Prefixes of user-role messages that Codex injects itself. */
const INJECTED_USER = /^\s*(<environment_context>|<user_instructions>|<instructions>|# AGENTS\.md instructions|<turn_aborted>|<user_shell_command>|<subagent_notification>|<permissions instructions>|<collaboration_mode>|<skill>|<codex_internal_context|<goal_context>|<agent_message_board_notification>)/i;

/** @param {string} text */
function cleanUser(text) {
  return text.replace(/^\s*## My request for Codex:\s*/, '').trim();
}

/**
 * @typedef {object} Item
 * @property {'user'|'assistant'|'system'|'call'|'output'} kind
 * @property {'event'|'response'} [src]
 * @property {string} [text]
 * @property {string} [ts]
 * @property {ToolCall} [call]
 * @property {string} [callId]
 * @property {unknown} [output]
 * @property {boolean} [isError]
 * @property {boolean} [fromItem]  produced by an item_completed event
 * @property {number} [turn]       index of the turn (counted by turn_context records)
 */

/**
 * @param {string} file
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Promise<Session>}
 */
export async function parseCodexFile(file, options) {
  const o = parseOptions(options);
  const session = emptySession('codex', file);
  /** @type {Item[]} */
  const items = [];
  let sawMeta = false;
  let turn = 0;

  for await (const { value: r, line } of readJsonl(file)) {
    const ts = toIso(r.timestamp);
    let type = r.type;
    let p = r.payload;
    // Very old rollouts: a bare header line, then bare response items.
    if (p === undefined) {
      if (line === 1 && typeof r.id === 'string' && !r.type) {
        type = 'session_meta';
        p = r;
      } else if (typeof r.type === 'string' && r.record_type === undefined) {
        type = 'response_item';
        p = r;
      } else continue;
    }
    if (!p || typeof p !== 'object') continue;

    if (type === 'session_meta') {
      if (sawMeta) continue; // forked/resumed rollouts can embed earlier metas
      sawMeta = true;
      if (typeof p.id === 'string') session.id = p.id;
      if (typeof p.cwd === 'string') session.cwd = p.cwd;
      session.startedAt = toIso(p.timestamp) || ts || '';
      if (p.git && typeof p.git.branch === 'string') session.gitBranch = p.git.branch;
    } else if (type === 'turn_context') {
      turn++;
      if (typeof p.model === 'string' && p.model) session.model = p.model;
      if (!session.cwd && typeof p.cwd === 'string') session.cwd = p.cwd;
    } else if (type === 'response_item') {
      const before = items.length;
      handleResponseItem(p, ts, items, o);
      for (let k = before; k < items.length; k++) items[k].turn = turn;
    } else if (type === 'event_msg') {
      const before = items.length;
      handleEvent(p, ts, items, o);
      for (let k = before; k < items.length; k++) items[k].turn = turn;
    } else if (type === 'compacted') {
      const msg = typeof p.message === 'string' ? p.message.trim() : '';
      items.push({ kind: 'system', text: msg ? `Summary of the earlier conversation:\n${msg}` : 'The earlier conversation was compacted.', ts });
    }
    if (ts) session.updatedAt = ts;
  }

  // User/assistant text is recorded twice (response items and events) in
  // most versions. Per turn, prefer the event copy when there is one; this
  // also works for rollouts resumed by a different Codex version.
  const turnsWith = (/** @type {(i: Item) => boolean} */ pred) => new Set(items.filter(pred).map((i) => i.turn));
  const evUser = turnsWith((i) => i.kind === 'user' && i.src === 'event');
  const evAssistant = turnsWith((i) => i.kind === 'assistant' && i.src === 'event');
  const itemTools = turnsWith((i) => i.kind === 'call' && !!i.fromItem);
  let lastUserRaw = '';

  /** @type {Message[]} */
  const messages = [];
  /** @type {Map<string, ToolCall>} */
  const calls = new Map();
  for (const it of items) {
    if (it.kind === 'user') {
      if ((evUser.has(it.turn) ? 'event' : 'response') !== it.src || !it.text) continue;
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'user' && lastUserRaw === it.text) continue;
      lastUserRaw = it.text;
      messages.push({ role: 'user', text: capText(it.text, o), timestamp: it.ts });
    } else if (it.kind === 'assistant') {
      if ((evAssistant.has(it.turn) ? 'event' : 'response') !== it.src || !it.text) continue;
      messages.push({ role: 'assistant', text: capText(it.text, o), timestamp: it.ts });
    } else if (it.kind === 'system') {
      messages.push({ role: 'system', text: capText(it.text || '', { maxText: 4000 }), timestamp: it.ts });
    } else if (it.kind === 'call' && it.call) {
      // Newer Codex versions run tools through a code-mode `exec` tool and
      // report the real commands/patches as item_completed events; prefer
      // those and drop the wrapper calls to avoid duplicates.
      if (itemTools.has(it.turn) && !it.fromItem && (it.call.name === 'exec' || filesFromToolCall(it.call).length || commandFromToolCall(it.call))) continue;
      const holder = currentAssistant(messages, it.ts);
      (holder.toolCalls = holder.toolCalls || []).push(it.call);
      if (it.callId) calls.set(it.callId, it.call);
    } else if (it.kind === 'output' && it.callId) {
      const tc = calls.get(it.callId);
      if (tc && !tc.output) setToolOutput(tc, it.output, o, it.isError);
    }
  }
  session.messages = messages;
  if (!session.id) session.id = idFromName(path.basename(file));
  const st = await statSafe(file);
  debug('codex', `${path.basename(file)}: ${messages.length} messages`);
  return finalizeSession(session, { mtime: st?.mtime });
}

/**
 * @param {any} p
 * @param {string|undefined} ts
 * @param {Item[]} items
 * @param {ReturnType<typeof parseOptions>} o
 */
function handleResponseItem(p, ts, items, o) {
  switch (p.type) {
    case 'message': {
      const text = contentText(p.content);
      if (p.role === 'user') {
        if (text && !INJECTED_USER.test(text)) items.push({ kind: 'user', src: 'response', text: cleanUser(text), ts });
      } else if (p.role === 'assistant') {
        if (text) items.push({ kind: 'assistant', src: 'response', text, ts });
      }
      break;
    }
    case 'agent_message': {
      const text = typeof p.message === 'string' ? p.message.trim() : contentText(p.content);
      if (text) items.push({ kind: 'assistant', src: 'response', text, ts });
      break;
    }
    case 'compaction':
    case 'compaction_summary':
    case 'context_compaction':
      items.push({ kind: 'system', text: 'The earlier conversation was compacted.', ts });
      break;
    case 'function_call': {
      items.push({ kind: 'call', call: makeToolCall(p.name, p.arguments, o), callId: p.call_id, ts });
      break;
    }
    case 'custom_tool_call': {
      // Freeform tools (e.g. apply_patch) carry raw text input.
      const input = typeof p.input === 'string' ? { input: p.input } : p.input;
      items.push({ kind: 'call', call: makeToolCall(p.name, input, o), callId: p.call_id, ts });
      break;
    }
    case 'local_shell_call': {
      const cmd = p.action && Array.isArray(p.action.command) ? p.action.command : [];
      items.push({ kind: 'call', call: makeToolCall('local_shell', { command: cmd, workdir: p.action?.working_directory }, o), callId: p.call_id || p.id, ts });
      break;
    }
    case 'web_search_call': {
      items.push({ kind: 'call', call: makeToolCall('web_search', { query: p.action?.query, action: p.action?.type }, o), ts });
      break;
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'local_shell_call_output': {
      let out = p.output;
      let isError = out && typeof out === 'object' && !Array.isArray(out) && out.success === false;
      // Older shell outputs are JSON strings: {"output": "...", "metadata": {"exit_code": 1}}
      if (typeof out === 'string' && out.startsWith('{"output"')) {
        try {
          const j = JSON.parse(out);
          if (j && typeof j.output === 'string') {
            out = j.output;
            const code = j.metadata && j.metadata.exit_code;
            if (typeof code === 'number' && code !== 0) isError = true;
          }
        } catch {
          /* keep the raw string */
        }
      }
      items.push({ kind: 'output', callId: p.call_id, output: out && typeof out === 'object' && !Array.isArray(out) && 'content' in out ? out.content : out, isError, ts });
      break;
    }
    default:
      break; // reasoning, unknown future types
  }
}

/**
 * @param {any} p
 * @param {string|undefined} ts
 * @param {Item[]} items
 * @param {ReturnType<typeof parseOptions>} o
 */
function handleEvent(p, ts, items, o) {
  switch (p.type) {
    case 'user_message': {
      const text = typeof p.message === 'string' ? cleanUser(p.message) : '';
      if (text && !INJECTED_USER.test(text)) items.push({ kind: 'user', src: 'event', text, ts });
      break;
    }
    case 'agent_message': {
      const text = typeof p.message === 'string' ? p.message.trim() : '';
      if (text) items.push({ kind: 'assistant', src: 'event', text, ts });
      break;
    }
    case 'turn_aborted':
      items.push({ kind: 'system', text: 'The user interrupted the agent here.', ts });
      break;
    case 'error':
      if (typeof p.message === 'string' && p.message.trim()) items.push({ kind: 'system', text: `Agent error: ${p.message.trim().slice(0, 500)}`, ts });
      break;
    case 'item_completed':
      if (p.item && typeof p.item === 'object') handleItem(p.item, ts, items, o);
      break;
    default:
      break;
  }
}

/**
 * Thread items reported by newer Codex versions (`event_msg/item_completed`).
 * @param {any} item
 * @param {string|undefined} ts
 * @param {Item[]} items
 * @param {ReturnType<typeof parseOptions>} o
 */
function handleItem(item, ts, items, o) {
  switch (item.type) {
    case 'UserMessage': {
      const text = cleanUser(contentText(item.content));
      if (text && !INJECTED_USER.test(text)) items.push({ kind: 'user', src: 'event', text, ts });
      break;
    }
    case 'AgentMessage': {
      const text = contentText(item.content);
      if (text) items.push({ kind: 'assistant', src: 'event', text, ts });
      break;
    }
    case 'CommandExecution': {
      const call = makeToolCall('shell', { command: item.command, cwd: item.cwd }, o);
      const out = item.aggregated_output ?? item.formatted_output ?? item.stdout;
      const code = Number(item.exit_code);
      setToolOutput(call, out, o, Number.isFinite(code) && code !== 0);
      items.push({ kind: 'call', call, fromItem: true, ts });
      break;
    }
    case 'FileChange': {
      const changes = item.changes && typeof item.changes === 'object' ? item.changes : {};
      const files = Object.entries(changes).map(([file, c]) => ({ path: file, kind: c && c.type, ...(c && c.move_path ? { moveTo: c.move_path } : {}) }));
      const call = makeToolCall('apply_patch', { files }, o);
      if (item.status && item.status !== 'completed') call.isError = true;
      items.push({ kind: 'call', call, fromItem: true, ts });
      break;
    }
    default:
      break;
  }
}

/**
 * Text of a Responses-API content array (input_text / output_text / text).
 * @param {unknown} content
 */
function contentText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && typeof c.text === 'string' && !/image/i.test(String(c.type)) ? c.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}
