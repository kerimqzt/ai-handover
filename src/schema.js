/**
 * The common session schema every agent parser produces.
 *
 * Everything here is plain data (JSON-serialisable) so other tools can
 * depend on it: `JSON.stringify(session)` is a stable export format.
 */

/** @typedef {'claude'|'codex'|'gemini'|'opencode'|'pi'} AgentName */

/**
 * A single tool invocation made by the assistant.
 * @typedef {object} ToolCall
 * @property {string} name     Tool name as the agent recorded it (e.g. `Edit`, `shell`, `replace`).
 * @property {Record<string, any>} input  Arguments, trimmed (long strings are truncated).
 * @property {string} [output] Result text, trimmed.
 * @property {boolean} [isError] True when the agent marked the result as an error.
 */

/**
 * @typedef {object} Message
 * @property {'user'|'assistant'|'system'} role
 * @property {string} text          Visible text (thinking/reasoning is not included).
 * @property {string} [timestamp]   ISO 8601.
 * @property {ToolCall[]} [toolCalls]
 */

/**
 * @typedef {object} TodoItem
 * @property {string} text
 * @property {'pending'|'in_progress'|'completed'|'cancelled'} status
 */

/**
 * @typedef {object} Session
 * @property {AgentName} agent
 * @property {string} id
 * @property {string} cwd
 * @property {string} [title]
 * @property {string} startedAt     ISO 8601.
 * @property {string} updatedAt     ISO 8601.
 * @property {string} [gitBranch]
 * @property {string} [model]
 * @property {string} file          Source file (for SQLite-backed agents: `<db>#<session id>`).
 * @property {Message[]} messages
 * @property {TodoItem[]} [todos]   Latest todo/plan list when the agent stores one outside tool calls.
 */

/**
 * Cheap metadata used for listing and picking a session before parsing it.
 * @typedef {object} SessionRef
 * @property {AgentName} agent
 * @property {string} id
 * @property {string} file
 * @property {string} [cwd]
 * @property {string} [title]
 * @property {string} [startedAt]
 * @property {string} updatedAt
 */

/**
 * Facts derived from a session's messages.
 * @typedef {object} Derived
 * @property {string[]} filesTouched  Files edited/written/patched, in first-touch order.
 * @property {string[]} commandsRun   Shell commands, in execution order (consecutive duplicates removed).
 * @property {string} [firstUserGoal] First real user prompt.
 * @property {string} [lastUserGoal]  Last real user prompt.
 * @property {TodoItem[]} todos       Latest todo list (from a todo tool or the session itself).
 */

/**
 * Options shared by the discovery functions.
 * @typedef {object} ScanOptions
 * @property {string} [cwd]           Project directory (defaults to process.cwd()).
 * @property {boolean} [all]          Ignore the project filter and return sessions from every directory.
 * @property {NodeJS.ProcessEnv} [env] Environment used to resolve agent home directories (defaults to process.env).
 */

/**
 * The interface each agent module implements.
 * @typedef {object} AgentParser
 * @property {AgentName} name
 * @property {string} displayName
 * @property {'verified'|'experimental'} status
 * @property {(opts: ScanOptions & { matches: (cwd: string|undefined) => boolean }) => Promise<SessionRef[]>} list
 * @property {(ref: SessionRef|string, opts?: ParseOptions) => Promise<Session>} read
 * @property {(file: string) => boolean} [ownsFile]  True when a file path looks like this agent's session file.
 */

/**
 * @typedef {object} ParseOptions
 * @property {number} [maxToolOutput]  Max characters kept per tool output (default 2000).
 * @property {number} [maxInputString] Max characters kept per string in tool inputs (default 800).
 * @property {number} [maxText]        Max characters kept per message text (default 50000).
 * @property {NodeJS.ProcessEnv} [env]
 */

export const AGENT_NAMES = /** @type {const} */ (['claude', 'codex', 'gemini', 'opencode', 'pi']);

export const DEFAULT_PARSE_OPTIONS = Object.freeze({
  maxToolOutput: 2000,
  maxInputString: 800,
  maxText: 50000,
});

/**
 * Fill parse options with defaults.
 * @param {ParseOptions} [opts]
 * @returns {Required<Omit<ParseOptions, 'env'>> & { env: NodeJS.ProcessEnv }}
 */
export function parseOptions(opts = {}) {
  return {
    maxToolOutput: opts.maxToolOutput ?? DEFAULT_PARSE_OPTIONS.maxToolOutput,
    maxInputString: opts.maxInputString ?? DEFAULT_PARSE_OPTIONS.maxInputString,
    maxText: opts.maxText ?? DEFAULT_PARSE_OPTIONS.maxText,
    env: opts.env ?? process.env,
  };
}

/**
 * Create an empty session object with required fields set.
 * @param {AgentName} agent
 * @param {string} file
 * @returns {Session}
 */
export function emptySession(agent, file) {
  return { agent, id: '', cwd: '', startedAt: '', updatedAt: '', file, messages: [] };
}

/**
 * Final clean-up shared by all parsers: fills timestamps from messages,
 * drops empty messages, and merges consecutive assistant messages that only
 * carry tool calls into the previous assistant message.
 * @param {Session} s
 * @param {{ mtime?: Date }} [hints]
 * @returns {Session}
 */
export function finalizeSession(s, hints = {}) {
  /** @type {Message[]} */
  const out = [];
  for (const m of s.messages) {
    const hasTools = Array.isArray(m.toolCalls) && m.toolCalls.length > 0;
    if (!m.text && !hasTools) continue;
    if (!hasTools) delete m.toolCalls;
    const prev = out[out.length - 1];
    if (prev && prev.role === 'assistant' && m.role === 'assistant' && !m.text && hasTools) {
      prev.toolCalls = [...(prev.toolCalls || []), ...(m.toolCalls || [])];
      continue;
    }
    out.push(m);
  }
  s.messages = out;
  const stamps = out.map((m) => m.timestamp).filter(Boolean).sort();
  if (!s.startedAt) s.startedAt = stamps[0] || (hints.mtime ? hints.mtime.toISOString() : '');
  const lastStamp = stamps[stamps.length - 1];
  if (!s.updatedAt || (lastStamp && lastStamp > s.updatedAt)) s.updatedAt = lastStamp || s.updatedAt;
  if (!s.updatedAt) s.updatedAt = hints.mtime ? hints.mtime.toISOString() : s.startedAt;
  if (!s.title) delete s.title;
  if (!s.gitBranch) delete s.gitBranch;
  if (!s.model) delete s.model;
  if (!s.todos || !s.todos.length) delete s.todos;
  return s;
}
