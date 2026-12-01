import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Home directory, honouring HOME / USERPROFILE overrides (os.homedir() already
 * does this on every platform; kept as one place to change).
 * @param {NodeJS.ProcessEnv} [env]
 */
export function homeDir(env = process.env) {
  if (env !== process.env) {
    const h = process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
    if (h) return h;
  }
  return os.homedir();
}

/**
 * Expand a leading `~` the way most agents do for their *_HOME variables.
 * @param {string} p
 * @param {NodeJS.ProcessEnv} [env]
 */
export function expandHome(p, env = process.env) {
  if (p === '~') return homeDir(env);
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(env), p.slice(2));
  return p;
}

/**
 * XDG data home (`$XDG_DATA_HOME` or `~/.local/share`). Note: the xdg-basedir
 * package used by OpenCode applies the same fallback on Windows and macOS.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function xdgDataHome(env = process.env) {
  const x = env.XDG_DATA_HOME;
  if (x && path.isAbsolute(x)) return x;
  return path.join(homeDir(env), '.local', 'share');
}

/**
 * Normalise a directory path for comparisons: resolved, no trailing
 * separator, case-folded on Windows (and macOS, whose default FS is
 * case-insensitive).
 * @param {string} p
 */
export function normDir(p) {
  if (!p) return '';
  let r = path.resolve(p);
  if (r.length > 1 && /[\\/]$/.test(r) && !/^[A-Za-z]:[\\/]$/.test(r)) r = r.replace(/[\\/]+$/, '');
  if (process.platform === 'win32') r = r.replace(/\//g, '\\').toLowerCase();
  else if (process.platform === 'darwin') r = r.toLowerCase();
  return r;
}

/**
 * True when `child` is `parent` or inside it.
 * @param {string} child
 * @param {string} parent
 */
export function isInside(child, parent) {
  const c = normDir(child);
  const p = normDir(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Walk up from `dir` to find the enclosing git work tree root (a directory
 * that contains `.git`, file or folder). Returns null outside a repository.
 * @param {string} dir
 */
export function findGitRoot(dir) {
  let cur = path.resolve(dir);
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}

/**
 * Build a matcher deciding whether a session cwd belongs to the project the
 * user is in. Sessions started in the current directory always match; inside
 * a git repository, sessions started anywhere in the same work tree match too.
 * The home directory and filesystem roots are never treated as a project
 * that contains everything below them: there only exact matches count.
 * @param {string} cwd
 * @returns {{ cwd: string, root: string|undefined, matches: (sessionCwd: string|undefined) => boolean }}
 */
export function projectMatcher(cwd) {
  const abs = path.resolve(cwd);
  const home = normDir(os.homedir());
  const isTop = (/** @type {string} */ p) => normDir(p) === home || path.dirname(path.resolve(p)) === path.resolve(p);
  const git = findGitRoot(abs);
  const root = git && !isTop(git) ? git : isTop(abs) ? undefined : abs;
  return {
    cwd: abs,
    root,
    matches: (sessionCwd) => !!sessionCwd && (normDir(sessionCwd) === normDir(abs) || (!!root && isInside(sessionCwd, root))),
  };
}

/**
 * List directory entries, returning [] when the directory does not exist.
 * @param {string} dir
 * @returns {Promise<fs.Dirent[]>}
 */
export async function readDirSafe(dir) {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * fs.stat that returns null instead of throwing.
 * @param {string} p
 */
export async function statSafe(p) {
  try {
    return await fs.promises.stat(p);
  } catch {
    return null;
  }
}
