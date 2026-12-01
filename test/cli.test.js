import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeFakeHome } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ai-handover.js');

/** @type {Awaited<ReturnType<typeof makeFakeHome>>} */
let fake;
before(async () => {
  fake = await makeFakeHome();
});
after(() => fake.cleanup());

/**
 * @param {string[]} args
 * @param {{ cwd?: string }} [opts]
 */
function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd || fake.project, env: fake.env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('--version and --help', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), '..', 'package.json'), 'utf8'));
  const v = run(['--version']);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), pkg.version);
  const h = run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /Usage:/);
  assert.match(h.stdout, /ai-handover <target>/);
});

test('list --json shows this project\'s sessions from every agent', () => {
  const r = run(['list', '--json', '--limit', '0']);
  assert.equal(r.code, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const agents = new Set(rows.map((x) => x.agent));
  for (const a of ['claude', 'codex', 'gemini', 'opencode', 'pi']) assert.ok(agents.has(a), `missing ${a}`);
  assert.ok(!rows.some((x) => x.id.startsWith('99999999')), 'session of another directory is excluded');
  assert.ok(!rows.some((x) => x.id === '0196ee00-0000-7000-8000-000000000003'), 'session without cwd is excluded');
  const ids = rows.map((x) => `${x.agent}:${x.id}`);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate sessions');
  const sorted = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  assert.deepEqual(rows.map((x) => x.id), sorted.map((x) => x.id), 'newest first');
  assert.equal(rows[0].agent, 'claude');
  const codex = rows.find((x) => x.id === '019abc00-0000-7000-8000-000000000001');
  assert.equal(codex.title, 'Fix date parser', 'title from session_index.jsonl');
  assert.ok(rows.every((x) => typeof x.messages === 'number'));
});

test('list --all includes other directories; --agent filters', () => {
  const all = JSON.parse(run(['list', '--all', '--json', '--limit', '0']).stdout);
  assert.ok(all.some((x) => x.id.startsWith('99999999')));
  const pi = JSON.parse(run(['list', '--agent', 'pi', '--json']).stdout);
  assert.deepEqual(pi.map((x) => x.agent), ['pi']);
  const piPositional = JSON.parse(run(['list', 'pi', '--json']).stdout);
  assert.deepEqual(piPositional.map((x) => x.agent), ['pi']);
  assert.equal(run(['list', 'nobody']).code, 2);
});

test('list table output', () => {
  const r = run(['list']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^AGENT\s+ID\s+UPDATED\s+MSGS\s+TITLE/);
  assert.match(r.stdout, /claude\s+11111111/);
});

test('list works from a subdirectory of the project (git root matching)', () => {
  const r = run(['list', '--json'], { cwd: path.join(fake.project, 'src') });
  assert.equal(r.code, 0);
  assert.ok(JSON.parse(r.stdout).length >= 5);
});

test('brief picks the latest session and honours --from / ids / -o', () => {
  const latest = run(['brief']);
  assert.equal(latest.code, 0, latest.stderr);
  assert.match(latest.stdout, /^# Handoff brief: Add dark mode toggle/);
  assert.match(latest.stdout, /Continue from here\./);

  const pi = run(['brief', '--from', 'pi']);
  assert.match(pi.stdout, /# Handoff brief: Async config loader/);

  const byId = run(['brief', '0199aaaa']);
  assert.equal(byId.code, 0, byId.stderr);
  assert.match(byId.stdout, /Add a --verbose flag to the CLI/);

  const opencodeId = run(['brief', 'legacy0001']);
  assert.equal(opencodeId.code, 0, opencodeId.stderr);
  assert.match(opencodeId.stdout, /Add pagination to \/users/, 'ses_ prefix is optional');

  const geminiShort = run(['brief', 'abcd1234']);
  assert.equal(geminiShort.code, 0, geminiShort.stderr);
  const geminiFull = run(['brief', 'abcd1234-0000-4000-8000-000000000001']);
  assert.equal(geminiFull.code, 0, geminiFull.stderr);
  assert.match(geminiFull.stdout, /Slugify unit tests/);

  const out = run(['brief', '--from', 'gemini', '-o', 'handoff.md', '--max-tokens', '1000']);
  assert.equal(out.code, 0, out.stderr);
  const text = fs.readFileSync(path.join(fake.project, 'handoff.md'), 'utf8');
  assert.match(text, /Slugify unit tests/);
  assert.ok(text.length <= 4000);
  assert.match(out.stderr, /Brief written to/);
});

test('brief --json emits the common schema', () => {
  const r = run(['brief', '--from', 'codex', '--json']);
  const s = JSON.parse(r.stdout);
  assert.equal(s.agent, 'codex');
  assert.ok(Array.isArray(s.messages));
  assert.deepEqual(s.derived.commandsRun, ['npm test']);
});

test('<target> writes the brief and prints the command when the CLI is missing', () => {
  const r = run(['codex']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Handoff brief from Claude Code session 11111111 written to \.ai-handover[\\/]brief-\d{8}-\d{6}\.md/);
  assert.match(r.stdout, /Codex CLI \(codex\) was not found on PATH/);
  assert.match(r.stdout, /codex "Read the handoff brief in \.ai-handover\/brief-\d{8}-\d{6}\.md and continue/);
  assert.match(r.stdout, /add "\.ai-handover\/" to your \.gitignore/);
  const files = fs.readdirSync(path.join(fake.project, '.ai-handover'));
  assert.ok(files.some((f) => /^brief-.*\.md$/.test(f)));

  const g = run(['gemini', '--no-launch']);
  assert.match(g.stdout, /Handoff brief from Claude Code/);
  assert.match(g.stdout, /gemini -i "Read the handoff brief/);

  const fromSelf = run(['claude', '--no-launch']);
  assert.doesNotMatch(fromSelf.stdout, /from Claude Code session/, 'target agent sessions are skipped by default');
  const oc = run(['opencode', '--no-launch', '--from', 'opencode']);
  assert.match(oc.stdout, /from OpenCode session/);
  assert.match(oc.stdout, /opencode --prompt "Read the handoff brief/);
});

test('<target> launches the agent CLI found on PATH with the prompt', () => {
  const bin = path.join(fake.root, 'fake-bin');
  fs.mkdirSync(bin, { recursive: true });
  const record = path.join(bin, 'args.txt');
  if (process.platform === 'win32') {
    // npm-style .cmd shim: must be started through cmd.exe
    fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off\r\n> "%~dp0args.txt" echo %*\r\nexit /b 7\r\n');
  } else {
    const sh = path.join(bin, 'codex');
    fs.writeFileSync(sh, '#!/bin/sh\nprintf "%s|" "$@" > "$(dirname "$0")/args.txt"\nexit 7\n');
    fs.chmodSync(sh, 0o755);
  }
  const env = { ...fake.env, PATH: bin + path.delimiter + (process.env.PATH || '') };
  const r = spawnSync(process.execPath, [BIN, 'codex'], { cwd: fake.project, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 7, `exit code of the child is passed through (stderr: ${r.stderr})`);
  assert.match(r.stdout, /Starting Codex CLI/);
  const got = fs.readFileSync(record, 'utf8');
  if (process.platform === 'win32') assert.match(got, /Read the handoff brief in \.ai-handover\/brief-\d{8}-\d{6}\.md and continue/);
  else {
    assert.match(got, /^# Handoff brief: Add dark mode toggle/, 'the whole brief is the first prompt');
    assert.match(got, /Continue from here\.\n?\|$/);
  }
});

test('errors and exit codes', () => {
  assert.equal(run(['--nope']).code, 2);
  assert.equal(run(['frobnicate']).code, 2);
  assert.equal(run(['brief', '--from', 'nobody']).code, 2);
  assert.equal(run(['brief', '--max-tokens', 'abc']).code, 2);
  assert.equal(run(['brief', '--output=']).code, 2);
  const empty = path.join(fake.root, 'work', 'empty');
  fs.mkdirSync(empty, { recursive: true });
  const none = run(['brief'], { cwd: empty });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /No sessions found/);
  const missing = run(['brief', 'deadbeef-not-there']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No session found with id/);
});
