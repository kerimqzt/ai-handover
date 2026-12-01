/**
 * Start a target agent's interactive CLI with the brief as its first prompt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** @typedef {import('./schema.js').AgentName} AgentName */

/**
 * How each CLI takes an initial prompt for an interactive session
 * (verified against each project's CLI help/source, see docs/formats.md).
 * @type {Record<AgentName, { bin: string, args: (prompt: string) => string[] }>}
 */
export const TARGETS = {
  claude: { bin: 'claude', args: (p) => [p] }, // claude [prompt]
  codex: { bin: 'codex', args: (p) => [p] }, // codex [PROMPT]
  gemini: { bin: 'gemini', args: (p) => ['-i', p] }, // gemini -i/--prompt-interactive <prompt>
  opencode: { bin: 'opencode', args: (p) => ['--prompt', p] }, // opencode [project] --prompt <prompt>
  pi: { bin: 'pi', args: (p) => [p] }, // pi [messages...]
};

/** Above this length the prompt is replaced by a pointer to the brief file. */
export const MAX_INLINE_PROMPT = process.platform === 'win32' ? 8000 : 100000;

/**
 * Find an executable on PATH (honours PATHEXT on Windows).
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function findOnPath(bin, env = process.env) {
  const pathVar = env.PATH || env.Path || env.path || '';
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  // Only extensions we know how to start (PATHEXT may also list .JS, .VBS, ...).
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter((e) => /^\.(com|exe|bat|cmd)$/i.test(e))
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir.replace(/^"(.*)"$/, '$1'), bin + ext.toLowerCase());
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/**
 * Short, single-line prompt that points the agent at the brief file. It
 * must survive being wrapped in double quotes by cmd.exe, PowerShell and
 * POSIX shells, so `"`, `%`, `!`, `$`, backticks and line breaks are removed.
 * @param {string} briefPath  brief path, relative to the working directory when possible
 */
export function pointerPrompt(briefPath) {
  const safe = briefPath.replace(/\\/g, '/').replace(/["%!$`\r\n]/g, '');
  return `Read the handoff brief in ${safe} and continue the task described there from where the previous agent stopped.`;
}

/**
 * Decide which prompt to pass and how to invoke the target.
 * @param {AgentName} target
 * @param {{ brief: string, briefRelPath: string, binPath: string|null }} p
 */
export function planLaunch(target, p) {
  const t = TARGETS[target];
  const isShim = process.platform === 'win32' && !!p.binPath && /\.(cmd|bat)$/i.test(p.binPath);
  // Linux limits a single argument to 128 KiB (bytes, not characters).
  const size = process.platform === 'win32' ? p.brief.length : Buffer.byteLength(p.brief, 'utf8');
  const inline = !isShim && size <= MAX_INLINE_PROMPT;
  const prompt = inline ? p.brief : pointerPrompt(p.briefRelPath);
  const args = t.args(prompt);
  // What we tell the user to run themselves (always the short form).
  const shortArgs = t.args(pointerPrompt(p.briefRelPath));
  const display = [t.bin, ...shortArgs.map(shellQuote)].join(' ');
  return { bin: t.bin, args, prompt, inline, isShim, display };
}

/**
 * Quote one argument for display in a POSIX shell / PowerShell / cmd.
 * The pointer prompt contains no characters that need escaping inside
 * double quotes, so plain double quotes work in all three.
 * @param {string} a
 */
export function shellQuote(a) {
  return /^[A-Za-z0-9._/:=-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * Spawn the target interactively and resolve with its exit code.
 * @param {string} binPath
 * @param {string[]} args
 * @param {{ cwd?: string, isShim?: boolean, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {Promise<number>}
 */
export function runInteractive(binPath, args, opts = {}) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    if (opts.isShim) {
      // .cmd/.bat shims must go through cmd.exe; args here are the short
      // pointer prompt, which has no cmd metacharacters.
      const line = [`"${binPath}"`, ...args.map((a) => (/^[A-Za-z0-9._/-]+$/.test(a) ? a : `"${a}"`))].join(' ');
      child = spawn(line, { stdio: 'inherit', shell: true, cwd: opts.cwd, env: opts.env });
    } else {
      child = spawn(binPath, args, { stdio: 'inherit', cwd: opts.cwd, env: opts.env });
    }
    const ignore = () => {};
    process.on('SIGINT', ignore); // let the child handle Ctrl+C
    child.on('error', (err) => {
      process.off('SIGINT', ignore);
      process.stderr.write(`ai-handover: could not start ${path.basename(binPath)}: ${err.message}\n`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      process.off('SIGINT', ignore);
      resolve(code ?? (signal ? 130 : 0));
    });
  });
}
