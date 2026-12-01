import fs from 'node:fs';
import path from 'node:path';
import { listSessions, readSession, findSession } from './sessions.js';
import { toBrief, DEFAULT_MAX_TOKENS } from './brief.js';
import { deriveFacts } from './derive.js';
import { AGENT_NAMES } from './schema.js';
import { TARGETS, findOnPath, planLaunch, runInteractive } from './launch.js';
import { oneLine, estimateTokens } from './util/text.js';
import { setDebug } from './util/debug.js';
import { findGitRoot } from './util/paths.js';

/** @typedef {import('./schema.js').AgentName} AgentName */
/** @typedef {import('./schema.js').SessionRef} SessionRef */

const LABEL = /** @type {Record<string, string>} */ ({ claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI', opencode: 'OpenCode', pi: 'Pi' });

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2 };

class UsageError extends Error {}

const HELP = `ai-handover - hand a coding-agent session over to another agent

Usage:
  ai-handover <target> [session] [options]   Write a brief and start <target> with it
  ai-handover brief [session] [options]      Print a handoff brief (Markdown)
  ai-handover list [options]                 List sessions for this directory

Targets / agents: ${AGENT_NAMES.join(', ')}

  [session] is a session id (or unique prefix) or a session file path.
  Without one, the most recent session for the current directory is used
  (for <target>, sessions of the target agent itself are skipped unless
  --from names it).

Options:
  --from, --agent <a>   Only consider sessions from this agent
  --latest              Use the most recent session (default)
  --all                 Look at sessions from every directory, not just this one
  --max-tokens <n>      Size budget of the brief (default ${DEFAULT_MAX_TOKENS}, ~4 chars/token)
  -o, --output <file>   Write the brief to this file
  --no-launch           <target>: write the brief and print the command, do not start it
  --json                list: JSON output; brief: the parsed session as JSON
  --limit <n>           list: show at most n sessions (default 20, 0 = all)
  --cwd <dir>           Act as if run in <dir>
  --debug               Print parser diagnostics to stderr
  -h, --help            Show this help
  -v, --version         Show the version

Examples:
  npx ai-handover codex              # continue the latest session here in Codex
  npx ai-handover claude --from gemini
  npx ai-handover list --all
  npx ai-handover brief -o handoff.md

Everything stays on your machine: ai-handover only reads local session files.
`;

/**
 * @typedef {object} Args
 * @property {string} [command]
 * @property {string} [session]
 * @property {AgentName} [from]
 * @property {boolean} all
 * @property {boolean} json
 * @property {boolean} launch
 * @property {boolean} help
 * @property {boolean} version
 * @property {boolean} debug
 * @property {number} maxTokens
 * @property {number} limit
 * @property {string} [output]
 * @property {string} cwd
 */

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export function parseArgs(argv) {
  /** @type {Args} */
  const a = { all: false, json: false, launch: true, help: false, version: false, debug: false, maxTokens: DEFAULT_MAX_TOKENS, limit: 20, cwd: process.cwd() };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      inline = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    const value = () => {
      if (inline !== undefined) {
        if (!inline) throw new UsageError(`Option ${arg} needs a value`);
        return inline;
      }
      const v = argv[++i];
      if (v === undefined || (v.startsWith('-') && v.length > 1)) throw new UsageError(`Option ${arg} needs a value`);
      return v;
    };
    const num = () => {
      const v = value();
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new UsageError(`Option ${arg} expects a non-negative integer, got "${v}"`);
      return n;
    };
    switch (arg) {
      case '-h':
      case '--help':
        a.help = true;
        break;
      case '-v':
      case '--version':
        a.version = true;
        break;
      case '--all':
        a.all = true;
        break;
      case '--json':
        a.json = true;
        break;
      case '--latest':
        break;
      case '--no-launch':
        a.launch = false;
        break;
      case '--debug':
        a.debug = true;
        break;
      case '--from':
      case '--agent': {
        const v = value().toLowerCase();
        if (!AGENT_NAMES.includes(/** @type {AgentName} */ (v))) throw new UsageError(`Unknown agent "${v}". Expected one of: ${AGENT_NAMES.join(', ')}`);
        a.from = /** @type {AgentName} */ (v);
        break;
      }
      case '--max-tokens':
        a.maxTokens = num();
        if (a.maxTokens < 500) throw new UsageError('--max-tokens must be at least 500');
        break;
      case '--limit':
        a.limit = num();
        break;
      case '-o':
      case '--output':
        a.output = value();
        break;
      case '--cwd':
        a.cwd = path.resolve(value());
        break;
      default:
        if (arg.startsWith('-') && arg.length > 1) throw new UsageError(`Unknown option ${arg}`);
        positional.push(arg);
    }
  }
  if (positional.length) a.command = positional.shift();
  if (positional.length) a.session = positional.shift();
  if (positional.length) throw new UsageError(`Unexpected argument "${positional[0]}"`);
  if ((a.command === 'list' || a.command === 'ls') && a.session) {
    // `ai-handover list codex` = `ai-handover list --agent codex`
    const v = a.session.toLowerCase();
    if (!AGENT_NAMES.includes(/** @type {AgentName} */ (v))) throw new UsageError(`Unknown agent "${a.session}". Expected one of: ${AGENT_NAMES.join(', ')}`);
    a.from = /** @type {AgentName} */ (v);
    a.session = undefined;
  }
  return a;
}

/** @returns {string} */
export function version() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

/**
 * Run the CLI.
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, env?: NodeJS.ProcessEnv }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const env = io.env || process.env;
  /** @type {Args} */
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      err.write(`ai-handover: ${e.message}\nRun "ai-handover --help" for usage.\n`);
      return EXIT.USAGE;
    }
    throw e;
  }
  if (args.debug) setDebug(true);
  if (args.version) {
    out.write(`${version()}\n`);
    return EXIT.OK;
  }
  if (args.help || !args.command) {
    out.write(HELP);
    return EXIT.OK;
  }
  if (!fs.existsSync(args.cwd)) {
    err.write(`ai-handover: directory not found: ${args.cwd}\n`);
    return EXIT.USAGE;
  }
  try {
    if (args.command === 'list' || args.command === 'ls') return await cmdList(args, out, err, env);
    if (args.command === 'brief') return await cmdBrief(args, out, err, env);
    if (args.command === 'help') {
      out.write(HELP);
      return EXIT.OK;
    }
    if (AGENT_NAMES.includes(/** @type {AgentName} */ (args.command))) return await cmdHandoff(/** @type {AgentName} */ (args.command), args, out, err, env);
    err.write(`ai-handover: unknown command "${args.command}". Expected list, brief or one of: ${AGENT_NAMES.join(', ')}\n`);
    return EXIT.USAGE;
  } catch (e) {
    err.write(`ai-handover: ${/** @type {Error} */ (e).message}\n`);
    if (args.debug && e instanceof Error && e.stack) err.write(`${e.stack}\n`);
    return EXIT.ERROR;
  }
}

/**
 * @param {Args} args
 * @param {NodeJS.WritableStream} out
 * @param {NodeJS.WritableStream} err
 * @param {NodeJS.ProcessEnv} env
 */
async function cmdList(args, out, err, env) {
  /** @type {string[]} */
  const notices = [];
  const refs = await listSessions({ cwd: args.cwd, all: args.all, agent: args.from, env, notices });
  for (const n of notices) err.write(`note: ${n}\n`);
  const shown = args.limit ? refs.slice(0, args.limit) : refs;
  const rows = await mapLimit(shown, 4, async (ref) => {
    try {
      const s = await readSession(ref, { env });
      const firstUser = s.messages.find((m) => m.role === 'user');
      return { ref, title: s.title || firstUser?.text || '', count: s.messages.length, updatedAt: s.updatedAt || ref.updatedAt, cwd: s.cwd || ref.cwd || '' };
    } catch (e) {
      return { ref, title: `(unreadable: ${/** @type {Error} */ (e).message})`, count: 0, updatedAt: ref.updatedAt, cwd: ref.cwd || '' };
    }
  });
  if (args.json) {
    const data = rows.map((r) => ({ agent: r.ref.agent, id: r.ref.id, cwd: r.cwd, title: r.title ? oneLine(r.title, 200) : undefined, startedAt: r.ref.startedAt, updatedAt: r.updatedAt, messages: r.count, file: r.ref.file }));
    out.write(JSON.stringify(data, null, 2) + '\n');
    return EXIT.OK;
  }
  if (!rows.length) {
    out.write(args.all ? 'No sessions found.\n' : `No sessions found for ${args.cwd}.\nTry "ai-handover list --all" to see sessions from every directory.\n`);
    return EXIT.OK;
  }
  const cols = process.stdout.columns || 100;
  const lines = rows.map((r) => {
    const base = `${r.ref.agent.padEnd(8)}  ${shortId(r.ref.id).padEnd(10)}  ${fmtLocal(r.updatedAt).padEnd(16)}  ${String(r.count).padStart(5)}  `;
    const where = args.all && r.cwd ? `[${path.basename(r.cwd)}] ` : '';
    return base + oneLine(where + r.title, Math.max(20, cols - base.length - 1));
  });
  out.write(`${'AGENT'.padEnd(8)}  ${'ID'.padEnd(10)}  ${'UPDATED'.padEnd(16)}  ${'MSGS'.padStart(5)}  TITLE\n${lines.join('\n')}\n`);
  if (args.limit && refs.length > args.limit) out.write(`… ${refs.length - args.limit} more (use --limit 0 to show all)\n`);
  return EXIT.OK;
}

/**
 * Pick and parse the session the user means.
 * @param {Args} args
 * @param {NodeJS.ProcessEnv} env
 * @param {AgentName} [exclude]
 * @param {NodeJS.WritableStream} [err]
 */
async function pickSession(args, env, exclude, err) {
  if (args.session) {
    const isPath = /[\\/]/.test(args.session) || /\.(jsonl?|jsonl\.zst|db)(#.*)?$/.test(args.session);
    if (isPath) return readSession(path.resolve(args.cwd, args.session), { env, agent: args.from });
    const ref = await findSession(args.session, { cwd: args.cwd, all: args.all, agent: args.from, env });
    if (!ref) throw new Error(`No session found with id "${args.session}".`);
    return readSession(ref, { env });
  }
  /** @type {string[]} */
  const notices = [];
  const refs = await listSessions({ cwd: args.cwd, all: args.all, agent: args.from, exclude: exclude && args.from !== exclude ? [exclude] : [], env, notices });
  if (err) for (const n of notices) err.write(`note: ${n}\n`);
  // Skip sessions that turn out to have no messages (e.g. opened and closed).
  for (const ref of refs.slice(0, 10)) {
    try {
      const s = await readSession(ref, { env });
      if (s.messages.some((m) => m.role === 'user')) return s;
    } catch (e) {
      if (err) err.write(`note: skipped unreadable ${LABEL[ref.agent]} session ${shortId(ref.id)}: ${/** @type {Error} */ (e).message}\n`);
    }
  }
  const scope = args.all ? 'on this machine' : `for ${args.cwd}`;
  const agentNote = args.from ? ` from ${LABEL[args.from]}` : exclude ? ` from agents other than ${LABEL[exclude]}` : '';
  throw new Error(`No sessions found${agentNote} ${scope}.${args.all ? '' : ' Try --all, or run "ai-handover list --all".'}`);
}

/**
 * @param {Args} args
 * @param {NodeJS.WritableStream} out
 * @param {NodeJS.WritableStream} err
 * @param {NodeJS.ProcessEnv} env
 */
async function cmdBrief(args, out, err, env) {
  const session = await pickSession(args, env, undefined, err);
  if (args.json) {
    const payload = JSON.stringify({ ...session, derived: deriveFacts(session) }, null, 2) + '\n';
    if (args.output) writeFile(path.resolve(args.cwd, args.output), payload);
    else out.write(payload);
    return EXIT.OK;
  }
  const brief = toBrief(session, { maxTokens: args.maxTokens });
  if (args.output) {
    const file = path.resolve(args.cwd, args.output);
    writeFile(file, brief);
    err.write(`Brief written to ${file} (${LABEL[session.agent]} session ${shortId(session.id)}, ~${estimateTokens(brief)} tokens)\n`);
  } else out.write(brief);
  return EXIT.OK;
}

/**
 * @param {AgentName} target
 * @param {Args} args
 * @param {NodeJS.WritableStream} out
 * @param {NodeJS.WritableStream} err
 * @param {NodeJS.ProcessEnv} env
 */
async function cmdHandoff(target, args, out, err, env) {
  const session = await pickSession(args, env, target, err);
  const brief = toBrief(session, { maxTokens: args.maxTokens, target });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const file = args.output ? path.resolve(args.cwd, args.output) : path.join(args.cwd, '.ai-handover', `brief-${stamp}.md`);
  writeFile(file, brief);
  const relative = path.relative(args.cwd, file);
  const rel = !relative || relative.startsWith('..') || path.isAbsolute(relative) ? file : relative;
  out.write(`Handoff brief from ${LABEL[session.agent]} session ${shortId(session.id)} written to ${rel} (~${estimateTokens(brief)} tokens).\n`);
  if (!args.output) gitignoreHint(args.cwd, out);

  const binPath = findOnPath(TARGETS[target].bin, env);
  const plan = planLaunch(target, { brief, briefRelPath: rel, binPath });
  if (!args.launch || !binPath) {
    if (!binPath && args.launch) out.write(`${LABEL[target]} (${TARGETS[target].bin}) was not found on PATH.\n`);
    out.write(`Start it with:\n\n  ${plan.display}\n\n`);
    return EXIT.OK;
  }
  if (!process.stdin.isTTY && (target === 'gemini' || target === 'pi')) {
    err.write(`note: ${LABEL[target]} needs an interactive terminal for this; if it does not start, run:\n  ${plan.display}\n`);
  }
  out.write(`Starting ${LABEL[target]}${plan.inline ? ' with the brief as the first prompt' : ' and pointing it at the brief file'}…\n`);
  return runInteractive(binPath, plan.args, { cwd: args.cwd, isShim: plan.isShim, env });
}

/**
 * @param {string} file
 * @param {string} text
 */
function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * Suggest ignoring the brief folder (never edits .gitignore).
 * @param {string} cwd
 * @param {NodeJS.WritableStream} out
 */
function gitignoreHint(cwd, out) {
  const root = findGitRoot(cwd);
  if (!root) return;
  let ignored = false;
  for (const f of [path.join(root, '.gitignore'), path.join(cwd, '.gitignore'), path.join(root, '.git', 'info', 'exclude')]) {
    try {
      if (/^\/?\.ai-handover\/?\s*$/m.test(fs.readFileSync(f, 'utf8'))) ignored = true;
    } catch {
      /* missing */
    }
  }
  if (!ignored) out.write('Tip: add ".ai-handover/" to your .gitignore so briefs are not committed.\n');
}

/** @param {string} id */
function shortId(id) {
  const clean = id.replace(/^(ses_)/, '');
  return clean.length > 10 ? clean.slice(0, 8) : clean;
}

/** @param {string} iso */
function fmtLocal(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '?';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, fn) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}
