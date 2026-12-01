/**
 * Derive agent-independent facts from a parsed session: files touched,
 * commands run, the user's goals and the latest todo list.
 */

/** @typedef {import('./schema.js').Session} Session */
/** @typedef {import('./schema.js').ToolCall} ToolCall */
/** @typedef {import('./schema.js').Derived} Derived */
/** @typedef {import('./schema.js').TodoItem} TodoItem */

// Tool names (lower-cased) that modify files, across agents:
// Claude Code: Edit, MultiEdit, Write, NotebookEdit; Codex: apply_patch;
// Gemini CLI: replace, write_file; OpenCode: edit, write, patch, multiedit;
// Pi: edit, write.
const EDIT_TOOLS = new Set([
  'edit', 'multiedit', 'write', 'notebookedit', 'apply_patch', 'patch', 'replace', 'write_file',
  'create_file', 'edit_file', 'str_replace_editor', 'str_replace_based_edit_tool', 'applypatch',
]);
// Tool names that run shell commands.
const SHELL_TOOLS = new Set([
  'bash', 'powershell', 'shell', 'shell_command', 'exec_command', 'local_shell', 'local_shell_call',
  'container.exec', 'run_shell_command', 'terminal', 'run_terminal_cmd', 'execute_command',
]);
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'absolute_path', 'filename', 'file'];

/**
 * @param {Session} session
 * @returns {Derived}
 */
export function deriveFacts(session) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const commands = [];
  /** @type {TodoItem[]|null} */
  let todos = null;
  /** @type {string[]} */
  const userPrompts = [];

  for (const m of session.messages) {
    if (m.role === 'user' && m.text.trim()) userPrompts.push(m.text);
    for (const tc of m.toolCalls || []) {
      files.push(...filesFromToolCall(tc));
      const cmd = commandFromToolCall(tc);
      if (cmd && commands[commands.length - 1] !== cmd) commands.push(cmd);
      const t = todosFromToolCall(tc);
      if (t) todos = t;
    }
  }
  if (session.todos && session.todos.length) todos = session.todos;
  // De-duplicate after making paths relative, ignoring slash direction (and
  // case for Windows-style paths).
  /** @type {string[]} */
  const filesTouched = [];
  const seen = new Set();
  for (const f of files) {
    const rel = relativise(f, session.cwd);
    let key = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (process.platform === 'win32' || /^[A-Za-z]:/.test(key) || /^[A-Za-z]:/.test(session.cwd || '')) key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    filesTouched.push(rel);
  }
  return {
    filesTouched,
    commandsRun: commands,
    firstUserGoal: userPrompts[0],
    lastUserGoal: userPrompts[userPrompts.length - 1],
    todos: todos || [],
  };
}

/**
 * Paths modified by a tool call (empty for non-editing tools).
 * @param {ToolCall} tc
 * @returns {string[]}
 */
export function filesFromToolCall(tc) {
  const name = baseName(tc.name);
  if (!EDIT_TOOLS.has(name)) return [];
  const input = tc.input || {};
  /** @type {string[]} */
  const out = [];
  // Structured change lists (Codex FileChange events, OpenCode patch parts).
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === 'string') out.push(f);
      else if (f && typeof f.path === 'string') out.push(f.path);
    }
  }
  for (const k of PATH_KEYS) {
    if (typeof input[k] === 'string' && input[k]) {
      out.push(input[k]);
      break;
    }
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) for (const k of PATH_KEYS) if (e && typeof e[k] === 'string') out.push(e[k]);
  }
  // apply_patch envelopes: "*** Update File: path", "*** Add File: path", ...
  const patchText = typeof input.patch === 'string' ? input.patch : typeof input.input === 'string' ? input.input : typeof input.patchText === 'string' ? input.patchText : '';
  if (patchText) out.push(...pathsFromPatch(patchText));
  return out.filter(Boolean);
}

/**
 * Extract file paths from an apply_patch envelope or a unified diff.
 * @param {string} text
 * @returns {string[]}
 */
export function pathsFromPatch(text) {
  /** @type {string[]} */
  const out = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$|^\+\+\+ (?:b\/)?(.+)$/gm;
  let m;
  while ((m = re.exec(text))) {
    const p = (m[1] || m[2] || m[3] || '').trim();
    if (p && p !== '/dev/null') out.push(p);
  }
  return out;
}

/**
 * The shell command of a tool call, as a single line, or undefined.
 * @param {ToolCall} tc
 * @returns {string|undefined}
 */
export function commandFromToolCall(tc) {
  const name = baseName(tc.name);
  if (!SHELL_TOOLS.has(name)) return undefined;
  const input = tc.input || {};
  let cmd = input.command ?? input.cmd ?? input.commandLine ?? input.script;
  if (Array.isArray(cmd)) cmd = unwrapShellArgv(cmd.map(String));
  if (typeof cmd !== 'string') return undefined;
  const flat = cmd.replace(/\s*\n\s*/g, ' ; ').trim();
  return flat || undefined;
}

/**
 * `["bash","-lc","npm test"]` -> `npm test`; other argv arrays are joined.
 * @param {string[]} argv
 */
function unwrapShellArgv(argv) {
  if (argv.length >= 3) {
    const exe = argv[0].split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '') || '';
    const flag = argv[argv.length - 2].toLowerCase();
    if (/^(ba|z|fi|da|k)?sh$|^pwsh$|^powershell$|^cmd$/.test(exe) && /^(-l?c|-command|\/c|-c)$/.test(flag)) {
      return argv[argv.length - 1];
    }
  }
  return argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

/**
 * Todo list carried by a todo/plan tool call, or null.
 * Claude Code `TodoWrite {todos:[{content,status}]}`, OpenCode `todowrite`,
 * Gemini CLI `write_todos {todos:[{description,status}]}`, Codex
 * `update_plan {plan:[{step,status}]}`.
 * @param {ToolCall} tc
 * @returns {TodoItem[]|null}
 */
export function todosFromToolCall(tc) {
  const name = baseName(tc.name);
  const input = tc.input || {};
  let list = null;
  if ((name === 'todowrite' || name === 'write_todos' || name === 'todo_write') && Array.isArray(input.todos)) list = input.todos;
  else if (name === 'update_plan' && Array.isArray(input.plan)) list = input.plan;
  if (!list) return null;
  return list
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      text: String(t.content ?? t.description ?? t.step ?? t.text ?? t.title ?? '').trim(),
      status: normStatus(t.status),
    }))
    .filter((t) => t.text);
}

/**
 * @param {unknown} s
 * @returns {TodoItem['status']}
 */
export function normStatus(s) {
  const v = String(s || '').toLowerCase().replace(/[\s-]/g, '_');
  if (v === 'completed' || v === 'done' || v === 'complete') return 'completed';
  if (v === 'in_progress' || v === 'active' || v === 'doing') return 'in_progress';
  if (v === 'cancelled' || v === 'canceled' || v === 'skipped') return 'cancelled';
  return 'pending';
}

/** @param {string} name */
function baseName(name) {
  const n = String(name || '').toLowerCase();
  // MCP-style "server__tool" / namespaced "functions.shell" names.
  const parts = n.split(/__|\./);
  return SHELL_TOOLS.has(n) || EDIT_TOOLS.has(n) ? n : parts[parts.length - 1];
}

/**
 * Show paths relative to the session cwd when they are inside it.
 * @param {string} file
 * @param {string} cwd
 */
function relativise(file, cwd) {
  if (!cwd) return file;
  const norm = (p) => p.replace(/\\/g, '/');
  const f = norm(file);
  let c = norm(cwd).replace(/\/+$/, '');
  const ci = process.platform === 'win32' || /^[A-Za-z]:\//.test(c);
  const fc = ci ? f.toLowerCase() : f;
  const cc = ci ? c.toLowerCase() : c;
  if (fc.startsWith(cc + '/')) return f.slice(c.length + 1);
  return file;
}
