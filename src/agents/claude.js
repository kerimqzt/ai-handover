/**
 * Claude Code sessions.
 *
 * Location: `$CLAUDE_CONFIG_DIR/projects/<encoded cwd>/<session uuid>.jsonl`
 * (default config dir `~/.claude`). The project directory name is the cwd
 * with every non-alphanumeric character replaced by `-`; names longer than
 * 200 characters are cut and suffixed with a base-36 hash. See docs/formats.md.
 */
import path from 'node:path';
import { readJsonl } from '../util/jsonl.js';
import { homeDir, expandHome, readDirSafe, statSafe } from '../util/paths.js';
import { parseOptions, emptySession, finalizeSession } from '../schema.js';
import { makeToolCall, setToolOutput, capText, stripInjected, currentAssistant } from './common.js';
import { toIso } from '../util/text.js';
import { debug } from '../util/debug.js';

/** @typedef {import('../schema.js').SessionRef} SessionRef */
/** @typedef {import('../schema.js').Session} Session */
/** @typedef {import('../schema.js').Message} Message */

const MAX_ENCODED = 200;

/** @param {NodeJS.ProcessEnv} env */
export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? expandHome(env.CLAUDE_CONFIG_DIR, env) : path.join(homeDir(env), '.claude');
}

/** @param {NodeJS.ProcessEnv} env */
export function claudeProjectsDir(env = process.env) {
  return path.join(claudeConfigDir(env), 'projects');
}

/**
 * 32-bit Java-style string hash used by Claude Code for long directory names.
 * @param {string} s
 */
function stringHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

/**
 * Encode a cwd into Claude Code's project directory name.
 * @param {string} cwd
 */
export function encodeProjectDir(cwd) {
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (enc.length <= MAX_ENCODED) return enc;
  return `${enc.slice(0, MAX_ENCODED)}-${Math.abs(stringHash(cwd)).toString(36)}`;
}

/**
 * Read the first records until one carries `cwd` (plus title hints).
 * @param {string} file
 */
async function readHead(file) {
  /** @type {{ cwd?: string, sessionId?: string, startedAt?: string }} */
  const head = {};
  let n = 0;
  for await (const { value: r } of readJsonl(file)) {
    if (++n > 200) break;
    if (!head.sessionId && typeof r.sessionId === 'string') head.sessionId = r.sessionId;
    if (!head.startedAt && r.timestamp) head.startedAt = toIso(r.timestamp);
    if (typeof r.cwd === 'string' && r.cwd) {
      head.cwd = r.cwd;
      break;
    }
  }
  return head;
}

/** @type {import('../schema.js').AgentParser} */
const claude = {
  name: 'claude',
  displayName: 'Claude Code',
  status: 'verified',

  async list(opts) {
    const env = opts.env || process.env;
    const root = claudeProjectsDir(env);
    const dirs = (await readDirSafe(root)).filter((d) => d.isDirectory());
    /** @type {string[]} */
    let candidates;
    if (opts.all) candidates = dirs.map((d) => d.name);
    else {
      const exact = new Set([opts.cwd, opts.root].filter(Boolean).map((p) => encodeProjectDir(/** @type {string} */ (p))));
      const prefix = opts.root ? encodeProjectDir(opts.root).slice(0, MAX_ENCODED) + '-' : null;
      const ci = process.platform === 'win32' || process.platform === 'darwin';
      const eq = (a, b) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);
      candidates = dirs
        .map((d) => d.name)
        .filter((n) => [...exact].some((e) => eq(n, e)) || (prefix && (ci ? n.toLowerCase().startsWith(prefix.toLowerCase()) : n.startsWith(prefix))));
    }
    /** @type {SessionRef[]} */
    const refs = [];
    for (const dir of candidates) {
      const full = path.join(root, dir);
      for (const f of await readDirSafe(full)) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(full, f.name);
        const st = await statSafe(file);
        if (!st || st.size === 0) continue;
        /** @type {SessionRef} */
        const ref = { agent: 'claude', id: f.name.slice(0, -'.jsonl'.length), file, updatedAt: st.mtime.toISOString() };
        if (!opts.all) {
          const head = await readHead(file);
          if (head.cwd && !opts.matches(head.cwd)) continue;
          if (head.cwd) ref.cwd = head.cwd;
          if (head.startedAt) ref.startedAt = head.startedAt;
        }
        refs.push(ref);
      }
    }
    return refs;
  },

  async read(refOrFile, options) {
    const file = typeof refOrFile === 'string' ? refOrFile : refOrFile.file;
    return parseClaudeFile(file, options);
  },

  ownsFile(file) {
    return /[\\/]projects[\\/][^\\/]+[\\/][^\\/]+\.jsonl$/i.test(file) && !/[\\/]subagents[\\/]/.test(file);
  },
};

export default claude;

/**
 * @typedef {object} Node
 * @property {string} [uuid]
 * @property {string|null} [parent]
 * @property {Message} [message]        a message to emit (user text, assistant text, system note)
 * @property {string} [msgId]           Anthropic message id for merging streamed assistant records
 * @property {any[]} [toolUses]         tool_use blocks
 * @property {any[]} [toolResults]      tool_result blocks
 */

/**
 * Parse one Claude Code JSONL transcript.
 * @param {string} file
 * @param {import('../schema.js').ParseOptions} [options]
 * @returns {Promise<Session>}
 */
export async function parseClaudeFile(file, options) {
  const o = parseOptions(options);
  const session = emptySession('claude', file);
  /** @type {Node[]} */
  const nodes = [];
  /** @type {Map<string, Node>} */
  const byUuid = new Map();
  let customTitle = '';
  let aiTitle = '';
  let summaryTitle = '';
  let lastUuid = '';

  for await (const { value: r } of readJsonl(file)) {
    const type = r.type;
    if (typeof r.sessionId === 'string' && !session.id) session.id = r.sessionId;
    if (typeof r.cwd === 'string' && r.cwd && !session.cwd) session.cwd = r.cwd;
    if (typeof r.gitBranch === 'string' && r.gitBranch && r.gitBranch !== 'HEAD') session.gitBranch = r.gitBranch;

    if (type === 'custom-title' && typeof r.customTitle === 'string') customTitle = r.customTitle;
    else if (type === 'ai-title' && typeof r.aiTitle === 'string') aiTitle = r.aiTitle;
    else if (type === 'summary' && typeof r.summary === 'string') summaryTitle = r.summary;
    if (r.isSidechain) continue;
    const isContent = type === 'user' || type === 'assistant' || type === 'system';
    // Records such as "attachment" or "progress" carry no content but are
    // links of the parentUuid chain, so they are kept as pass-through nodes.
    if (!isContent && typeof r.uuid !== 'string') continue;

    const ts = toIso(r.timestamp);
    /** @type {Node} */
    const node = { uuid: r.uuid, parent: r.parentUuid ?? r.logicalParentUuid ?? null };
    if (!isContent) {
      // pass-through
    } else if (type === 'system') {
      if (r.subtype === 'compact_boundary') node.message = { role: 'system', text: '[earlier conversation was compacted]', timestamp: ts };
    } else if (type === 'assistant') {
      const msg = r.message || {};
      if (typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<')) session.model = msg.model;
      const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
      const text = blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
      node.msgId = typeof msg.id === 'string' ? msg.id : undefined;
      node.toolUses = blocks.filter((b) => b && b.type === 'tool_use');
      if (r.isApiErrorMessage || r.error) {
        if (text) node.message = { role: 'system', text: `Agent error: ${capText(text, { maxText: 500 })}`, timestamp: ts };
      } else if (text || node.toolUses.length) {
        node.message = { role: 'assistant', text: capText(text, o), timestamp: ts };
      }
    } else {
      // user record: real prompt, tool results, or harness-injected meta text
      const msg = r.message || {};
      const content = msg.content;
      if (Array.isArray(content)) node.toolResults = content.filter((b) => b && b.type === 'tool_result');
      // origin.kind is "human" for typed prompts; background task
      // notifications and similar harness messages use other kinds.
      const fromHarness = r.origin && typeof r.origin.kind === 'string' && r.origin.kind !== 'human';
      if (!r.isMeta && !fromHarness) {
        const raw = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
        const cleaned = cleanUserText(raw);
        if (cleaned) {
          if (r.isCompactSummary) node.message = { role: 'system', text: capText(`Summary of the earlier conversation:\n${cleaned}`, o), timestamp: ts };
          else if (/^\[Request interrupted by user/.test(cleaned)) node.message = { role: 'system', text: 'The user interrupted the agent here.', timestamp: ts };
          else node.message = { role: 'user', text: capText(cleaned, o), timestamp: ts };
        }
      }
    }
    if (!node.message && !node.toolUses?.length && !node.toolResults?.length && !r.uuid) continue;
    nodes.push(node);
    if (r.uuid) {
      byUuid.set(r.uuid, node);
      lastUuid = r.uuid;
    }
  }

  // Keep only the active branch (the chain from the last record back to the
  // root) so rewound/edited branches do not leak into the brief.
  let active = nodes;
  if (lastUuid) {
    const keep = new Set();
    let cur = byUuid.get(lastUuid);
    let guard = 0;
    while (cur && guard++ < 1e6) {
      keep.add(cur);
      cur = cur.parent ? byUuid.get(cur.parent) : undefined;
    }
    if (keep.size >= 2 || nodes.length < 2) active = nodes.filter((n) => !n.uuid || keep.has(n));
  }

  /** @type {Map<string, import('../schema.js').ToolCall>} */
  const callsById = new Map();
  /** @type {Message[]} */
  const messages = [];
  /** @type {string|undefined} */
  let lastMsgId;
  for (const n of active) {
    if (n.message) {
      const prev = messages[messages.length - 1];
      if (n.message.role === 'assistant' && n.msgId && n.msgId === lastMsgId && prev && prev.role === 'assistant') {
        if (n.message.text) prev.text = prev.text ? `${prev.text}\n${n.message.text}` : n.message.text;
      } else {
        messages.push(n.message);
      }
      lastMsgId = n.message.role === 'assistant' ? n.msgId : undefined;
    }
    if (n.toolUses?.length) {
      const holder = currentAssistant(messages, n.message?.timestamp);
      holder.toolCalls = holder.toolCalls || [];
      for (const b of n.toolUses) {
        const tc = makeToolCall(b.name, b.input, o);
        holder.toolCalls.push(tc);
        if (typeof b.id === 'string') callsById.set(b.id, tc);
      }
    }
    for (const b of n.toolResults || []) setToolOutput(callsById.get(b.tool_use_id), b.content, o, b.is_error === true);
  }
  session.messages = messages;
  session.title = customTitle || aiTitle || summaryTitle || undefined;
  if (!session.id) session.id = path.basename(file, '.jsonl');
  const st = await statSafe(file);
  debug('claude', `${path.basename(file)}: ${messages.length} messages`);
  return finalizeSession(session, { mtime: st?.mtime });
}

/**
 * Turn slash-command markup into plain text and drop local command output.
 * @param {string} raw
 */
function cleanUserText(raw) {
  let t = String(raw || '');
  if (/^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|task-notification)>/.test(t)) return '';
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t);
    const name = cmd[1].trim();
    return `${name.startsWith('/') ? name : '/' + name}${args && args[1].trim() ? ' ' + args[1].trim() : ''}`;
  }
  const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(t);
  if (bash) return `! ${bash[1].trim()}`;
  t = stripInjected(t);
  return t;
}

export { cleanUserText as _cleanUserText };
