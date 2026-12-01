// Shared test helpers: build a fake HOME with synthetic sessions for every
// agent, pointing at a fake project directory. All data is synthetic.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeClaudeProjectDir, encodePiDir, geminiProjectHash, geminiRegistryKey } from '../src/agents/index.js';
import { loadSqlite } from '../src/util/sqlite.js';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/**
 * Copy a fixture, replacing __CWD__ with a JSON-escaped project path.
 * @param {string} rel
 * @param {string} dest
 * @param {string} cwd
 * @param {string} [mtimeIso]
 */
export function placeFixture(rel, dest, cwd, mtimeIso) {
  const text = fs.readFileSync(path.join(FIXTURES, rel), 'utf8').replaceAll('__CWD__', JSON.stringify(cwd).slice(1, -1));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  if (mtimeIso) {
    const t = new Date(mtimeIso);
    fs.utimesSync(dest, t, t);
  }
  return dest;
}

/** Fixture text with __CWD__ replaced, written to a temp file. */
export function fixtureFile(rel, cwd, dir) {
  return placeFixture(rel, path.join(dir, path.basename(rel)), cwd);
}

/**
 * Build a temp HOME with sessions from all five agents for one project.
 * @returns {Promise<{ root: string, home: string, project: string, env: NodeJS.ProcessEnv, hasSqlite: boolean, cleanup: () => void }>}
 */
export async function makeFakeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-handover-test-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'work', 'demo-app');
  const other = path.join(root, 'work', 'other-app');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(other, { recursive: true });

  // Claude Code
  placeFixture('claude/session.jsonl', path.join(home, '.claude', 'projects', encodeClaudeProjectDir(project), '11111111-2222-4333-8444-555555555555.jsonl'), project, '2026-11-30T10:07:30Z');
  // A Claude session for another directory (must not show up for `project`).
  placeFixture('claude/session.jsonl', path.join(home, '.claude', 'projects', encodeClaudeProjectDir(other), '99999999-2222-4333-8444-555555555555.jsonl'), other, '2026-11-30T11:00:00Z');

  // Codex
  const codex = path.join(home, '.codex');
  placeFixture('codex/rollout-2026-11-30T09-00-00-019abc00-0000-7000-8000-000000000001.jsonl', path.join(codex, 'sessions', '2026', '11', '30', 'rollout-2026-11-30T09-00-00-019abc00-0000-7000-8000-000000000001.jsonl'), project, '2026-11-30T09:00:16Z');
  placeFixture('codex/rollout-2025-10-01T08-00-00-0199aaaa-0000-7000-8000-000000000002.jsonl', path.join(codex, 'sessions', '2025', '10', '01', 'rollout-2025-10-01T08-00-00-0199aaaa-0000-7000-8000-000000000002.jsonl'), project, '2025-10-01T08:00:09Z');
  placeFixture('codex/rollout-2025-05-20-legacy.jsonl', path.join(codex, 'sessions', 'rollout-2025-05-20-legacy.jsonl'), project, '2025-05-20T12:00:00Z');
  placeFixture('codex/session_index.jsonl', path.join(codex, 'session_index.jsonl'), project);

  // Gemini CLI: current slug layout + a legacy hash dir
  const gemini = path.join(home, '.gemini');
  fs.mkdirSync(path.join(gemini, 'tmp', 'demo-app'), { recursive: true });
  fs.writeFileSync(path.join(gemini, 'projects.json'), JSON.stringify({ projects: { [geminiRegistryKey(project)]: 'demo-app' } }));
  fs.writeFileSync(path.join(gemini, 'tmp', 'demo-app', '.project_root'), geminiRegistryKey(project));
  placeFixture('gemini/session-2026-11-30T08-00-abcd1234.jsonl', path.join(gemini, 'tmp', 'demo-app', 'chats', 'session-2026-11-30T08-00-abcd1234.jsonl'), project, '2026-11-30T08:02:01Z');
  // Gemini CLI's migration copies hash folders to slug folders, so the same
  // session can exist twice; it must be listed once.
  placeFixture('gemini/session-2026-11-30T08-00-abcd1234.jsonl', path.join(gemini, 'tmp', geminiProjectHash(project), 'chats', 'session-2026-11-30T08-00-abcd1234.jsonl'), project, '2026-11-30T08:01:00Z');
  placeFixture('gemini/session-2025-10-01T12-00-ef567890.json', path.join(gemini, 'tmp', geminiProjectHash(project), 'chats', 'session-2025-10-01T12-00-ef567890.json'), project, '2025-10-01T12:05:00Z');

  // Pi
  placeFixture('pi/2026-11-30T07-00-00-000Z_019a0000-0000-7000-8000-000000000001.jsonl', path.join(home, '.pi', 'agent', 'sessions', encodePiDir(project), '2026-11-30T07-00-00-000Z_019a0000-0000-7000-8000-000000000001.jsonl'), project, '2026-11-30T07:03:36Z');

  // OpenCode: legacy JSON storage, plus SQLite (v1 + v2 tables) when node:sqlite exists
  const ocData = path.join(home, '.local', 'share', 'opencode');
  for (const f of walk(path.join(FIXTURES, 'opencode', 'storage'))) {
    const rel = path.relative(path.join(FIXTURES, 'opencode'), f);
    placeFixture(path.join('opencode', rel), path.join(ocData, rel), project);
  }
  const hasSqlite = !!(await loadSqlite());
  if (hasSqlite) await buildOpencodeDb(path.join(ocData, 'opencode.db'), project);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: '',
    CLAUDE_CONFIG_DIR: '',
    CODEX_HOME: '',
    GEMINI_CLI_HOME: '',
    PI_CODING_AGENT_DIR: '',
    PI_CODING_AGENT_SESSION_DIR: '',
    OPENCODE_DB: '',
    PATH: path.join(root, 'empty-bin'), // no agent CLIs: launching must fall back to printing the command
    AI_HANDOVER_DEBUG: '',
  };
  fs.mkdirSync(env.PATH, { recursive: true });
  for (const k of Object.keys(env)) if (env[k] === '') delete env[k];
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return { root, home, project, other, env, hasSqlite, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** @param {string} dir */
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/**
 * Create a SQLite DB with the OpenCode v1 and v2 session tables (only the
 * columns ai-handover reads) filled from fixtures/opencode/sqlite-rows.json.
 * @param {string} file
 * @param {string} cwd
 */
export async function buildOpencodeDb(file, cwd) {
  const sqlite = await loadSqlite();
  const rows = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'opencode', 'sqlite-rows.json'), 'utf8').replaceAll('__CWD__', JSON.stringify(cwd).slice(1, -1)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE todo (session_id TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, position INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, PRIMARY KEY (session_id, position));
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
  `);
  const ins = (table, cols, values) => db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...values);
  for (const s of rows.v1.session) ins('session', Object.keys(s), Object.values(s));
  for (const m of rows.v1.message) ins('message', ['id', 'session_id', 'time_created', 'time_updated', 'data'], [m.id, m.session_id, m.time_created, m.time_created, JSON.stringify(m.data)]);
  for (const p of rows.v1.part) ins('part', ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data'], [p.id, p.message_id, p.session_id, 0, 0, JSON.stringify(p.data)]);
  for (const t of rows.v1.todo) ins('todo', [...Object.keys(t), 'time_created', 'time_updated'], [...Object.values(t), 0, 0]);
  for (const s of rows.v2.session_v2) ins('session_v2', Object.keys(s), Object.values(s));
  for (const m of rows.v2.session_message) ins('session_message', ['id', 'session_id', 'type', 'seq', 'time_created', 'time_updated', 'data'], [m.id, m.session_id, m.type, m.seq, m.time_created, m.time_created, JSON.stringify(m.data)]);
  for (const p of rows.v2.session_part) ins('session_part', ['message_id', 'session_id', 'ordinal', 'type', 'call_id', 'time_created', 'time_updated', 'data'], [p.message_id, p.session_id, p.ordinal, p.type, p.call_id, 0, 0, JSON.stringify(p.data)]);
  db.close();
}
