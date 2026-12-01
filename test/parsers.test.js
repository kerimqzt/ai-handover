import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsers, parseClaudeFile, parseCodexFile, parseGeminiFile, parsePiFile, encodeClaudeProjectDir, encodePiDir, geminiProjectHash } from '../src/agents/index.js';
import { deriveFacts } from '../src/index.js';
import { fixtureFile, makeFakeHome } from './helpers.js';

const CWD = process.platform === 'win32' ? 'C:\\work\\demo-app' : '/work/demo-app';
let tmp;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-baton-parsers-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const texts = (s) => s.messages.map((m) => `${m.role}:${m.text}`);
const allText = (s) => JSON.stringify(s);

describe('path encoders', () => {
  test('Claude Code project dir name', () => {
    assert.equal(encodeClaudeProjectDir('C:\\Users\\dev\\demo-app'), 'C--Users-dev-demo-app');
    assert.equal(encodeClaudeProjectDir('/home/dev/my_app.v2'), '-home-dev-my-app-v2');
    assert.equal(encodeClaudeProjectDir('D:\\Projeler\\Kerim İş'), 'D--Projeler-Kerim---');
    const long = '/home/dev/' + 'x'.repeat(250);
    const enc = encodeClaudeProjectDir(long);
    assert.equal(enc.slice(0, 200), long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200));
    assert.match(enc, /^.{200}-[0-9a-z]+$/);
  });
  test('Pi session dir name', () => {
    if (process.platform === 'win32') assert.equal(encodePiDir('D:\\Projeler\\Odoo Apps'), '--D--Projeler-Odoo Apps--');
    else assert.equal(encodePiDir('/home/dev/demo-app'), '--home-dev-demo-app--');
  });
  test('Gemini legacy project hash is sha256 of the resolved path', () => {
    assert.match(geminiProjectHash(CWD), /^[0-9a-f]{64}$/);
  });
});

describe('Claude Code parser', () => {
  test('parses messages, tools, titles and the active branch', async () => {
    const s = await parseClaudeFile(fixtureFile('claude/session.jsonl', CWD, tmp));
    assert.equal(s.agent, 'claude');
    assert.equal(s.id, '11111111-2222-4333-8444-555555555555');
    assert.equal(s.cwd, CWD);
    assert.equal(s.gitBranch, 'feature/dark-mode');
    assert.equal(s.model, 'claude-sonnet-4-5');
    assert.equal(s.title, 'Add dark mode toggle');
    assert.equal(s.startedAt, '2026-11-30T10:00:00.000Z');
    assert.equal(s.updatedAt, '2026-11-30T10:07:30.000Z');
    const t = texts(s);
    assert.equal(t[0], 'user:Add a dark mode toggle to the settings page of demo-app. Persist the choice in localStorage.');
    assert.equal(t[1], "assistant:I'll look at the settings page first.");
    assert.ok(t.includes('user:Use CSS custom properties for the theme colors.'), 'system-reminder stripped');
    assert.ok(t.some((x) => x.startsWith('system:Agent error: Usage limit reached')));
    const blob = allText(s);
    for (const hidden of ['secret reasoning', 'ABANDONED BRANCH', 'cookie', 'SIDECHAIN', 'local-command-caveat', 'task-notification', 'cut off']) {
      assert.ok(!blob.includes(hidden), `should not contain "${hidden}"`);
    }
    // Streamed blocks of one API message are merged; tool calls hang on it.
    const first = s.messages[1];
    assert.deepEqual(first.toolCalls?.map((c) => c.name), ['Read', 'Edit', 'Bash', 'TodoWrite']);
    assert.equal(first.toolCalls?.[2].output, '1 failing: settings renders toggle');
    assert.equal(first.toolCalls?.[2].isError, true);
  });

  test('derived facts', async () => {
    const s = await parseClaudeFile(fixtureFile('claude/session.jsonl', CWD, tmp));
    const d = deriveFacts(s);
    assert.deepEqual(d.filesTouched, ['src/settings.js', 'src/theme.css']);
    assert.deepEqual(d.commandsRun, ['npm test']);
    assert.equal(d.lastUserGoal, 'Use CSS custom properties for the theme colors.');
    assert.deepEqual(d.todos.map((x) => x.status), ['completed', 'in_progress', 'pending']);
  });

  test('streams a large transcript and trims tool output', async () => {
    const file = path.join(tmp, 'big.jsonl');
    const out = fs.openSync(file, 'w');
    const big = 'x'.repeat(20000);
    let parent = null;
    for (let i = 0; i < 1500; i++) {
      const u = { type: 'user', uuid: `u${i}`, parentUuid: parent, sessionId: 'big', cwd: CWD, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), message: { role: 'user', content: i % 2 ? [{ type: 'tool_result', tool_use_id: `t${i - 1}`, content: big }] : `prompt ${i}` } };
      const a = { type: 'assistant', uuid: `a${i}`, parentUuid: `u${i}`, sessionId: 'big', cwd: CWD, timestamp: u.timestamp, message: { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }, { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i}` } }] } };
      fs.writeSync(out, JSON.stringify(u) + '\n' + JSON.stringify(a) + '\n');
      parent = `a${i}`;
    }
    fs.closeSync(out);
    assert.ok(fs.statSync(file).size > 15 * 1024 * 1024);
    const t0 = Date.now();
    const s = await parseClaudeFile(file);
    const ms = Date.now() - t0;
    assert.equal(s.messages.filter((m) => m.role === 'user').length, 750);
    const outputs = s.messages.flatMap((m) => m.toolCalls || []).map((c) => c.output || '');
    assert.ok(outputs.every((o) => o.length <= 2000), 'tool outputs are trimmed');
    assert.ok(ms < 15000, `parse took ${ms}ms`);
  });
});

describe('Codex CLI parser', () => {
  test('current (paginated) rollout', async () => {
    const s = await parseCodexFile(fixtureFile('codex/rollout-2026-11-30T09-00-00-019abc00-0000-7000-8000-000000000001.jsonl', CWD, tmp));
    assert.equal(s.id, '019abc00-0000-7000-8000-000000000001');
    assert.equal(s.cwd, CWD);
    assert.equal(s.gitBranch, 'main');
    assert.equal(s.model, 'gpt-5-codex');
    const users = s.messages.filter((m) => m.role === 'user');
    assert.deepEqual(users.map((m) => m.text), ['Fix the failing date parser test in utils/date.js']);
    assert.deepEqual(
      s.messages.filter((m) => m.role === 'assistant' && m.text).map((m) => m.text),
      ['Running the tests first.', 'Fixed the timezone offset handling in utils/date.js. Next: add a regression test.'],
    );
    const calls = s.messages.flatMap((m) => m.toolCalls || []);
    assert.deepEqual(calls.map((c) => c.name), ['shell', 'apply_patch', 'update_plan'], 'code-mode exec wrappers are replaced by item events');
    assert.ok(!allText(s).includes('environment_context'));
    const d = deriveFacts(s);
    assert.deepEqual(d.commandsRun, ['npm test']);
    assert.deepEqual(d.filesTouched, ['utils/date.js']);
    assert.deepEqual(d.todos.map((t) => `${t.status}:${t.text}`), ['completed:Reproduce the failure', 'completed:Fix offset parsing', 'pending:Add a regression test']);
  });

  test('2025 rollout with event_msg user/agent messages', async () => {
    const s = await parseCodexFile(fixtureFile('codex/rollout-2025-10-01T08-00-00-0199aaaa-0000-7000-8000-000000000002.jsonl', CWD, tmp));
    assert.deepEqual(texts(s).filter((t) => !t.startsWith('assistant:') || t.length > 10), ['user:Add a --verbose flag to the CLI', 'assistant:Added the --verbose flag and documented it.']);
    assert.equal(s.gitBranch, 'develop');
    const d = deriveFacts(s);
    assert.deepEqual(d.commandsRun, ['grep -n verbose src/cli.js']);
    const grep = s.messages.flatMap((m) => m.toolCalls || []).find((c) => c.name === 'shell');
    assert.equal(grep?.isError, true, 'exit_code from the JSON-encoded output');
    assert.equal(grep?.output, undefined, 'empty output after decoding');
    assert.deepEqual(d.filesTouched, ['src/cli.js', 'docs/flags.md']);
  });

  test('pre-September-2025 rollout without type wrapper', async () => {
    const s = await parseCodexFile(fixtureFile('codex/rollout-2025-05-20-legacy.jsonl', CWD, tmp));
    assert.equal(s.id, '0196ee00-0000-7000-8000-000000000003');
    assert.deepEqual(texts(s), ['user:Explain what main.go does', 'assistant:It starts an HTTP server on port 8080.']);
  });
});

describe('Gemini CLI parser', () => {
  test('JSONL with $set, $rewindTo, $patch and re-appended messages', async () => {
    const s = await parseGeminiFile(fixtureFile('gemini/session-2026-11-30T08-00-abcd1234.jsonl', CWD, tmp));
    assert.equal(s.id, 'abcd1234-0000-4000-8000-000000000001');
    assert.equal(s.title, 'Slugify unit tests');
    assert.equal(s.model, 'gemini-2.5-flash');
    assert.deepEqual(texts(s), [
      'user:Write unit tests for the slugify helper',
      "assistant:I'll create the test file.",
      'user:Now run the tests',
      'assistant:All 4 tests pass. Next: cover unicode input.',
      "system:Error: Quota exceeded for quota metric 'Gemini 2.5 Pro Requests'.",
    ]);
    assert.ok(!allText(s).includes('REWOUND'));
    assert.ok(!allText(s).includes('hidden thought'));
    const calls = s.messages.flatMap((m) => m.toolCalls || []);
    assert.equal(calls.length, 2, 're-appended message replaces the earlier copy');
    assert.equal(calls[0].output, 'Successfully created and wrote to new file.');
    assert.equal(calls[1].output, '4 passing');
    s.cwd = CWD; // known from the project registry when read via list()
    const d = deriveFacts(s);
    assert.deepEqual(d.commandsRun, ['npm test -- slugify']);
    assert.deepEqual(d.filesTouched, ['test/slugify.test.js']);
  });

  test('legacy single-document JSON', async () => {
    const s = await parseGeminiFile(fixtureFile('gemini/session-2025-10-01T12-00-ef567890.json', CWD, tmp));
    assert.equal(s.id, 'ef567890-0000-4000-8000-000000000002');
    assert.deepEqual(texts(s), ['user:Rename the fetchUser function to loadUser', 'assistant:Renamed it in api.ts.']);
    assert.deepEqual(deriveFacts(s).filesTouched, ['src/api.ts']);
  });
});

describe('Pi parser', () => {
  test('follows the active branch and maps tool results', async () => {
    const s = await parsePiFile(fixtureFile('pi/2026-11-30T07-00-00-000Z_019a0000-0000-7000-8000-000000000001.jsonl', CWD, tmp));
    assert.equal(s.id, '019a0000-0000-7000-8000-000000000001');
    assert.equal(s.cwd, CWD);
    assert.equal(s.title, 'Async config loader');
    assert.equal(s.model, 'claude-sonnet-4-5');
    const blob = allText(s);
    assert.ok(!blob.includes('ABANDONED'));
    assert.ok(!blob.includes('hidden pi thinking'));
    assert.deepEqual(
      s.messages.filter((m) => m.role === 'user').map((m) => m.text),
      ['Refactor the config loader to use async fs', 'Also add a test for the loader', '! git status --short', 'Commit it and update the README'],
    );
    assert.match(s.messages[s.messages.length - 1].text, /Agent error: 429/);
    const d = deriveFacts(s);
    assert.deepEqual(d.filesTouched, ['src/config.js', 'test/config.test.js']);
    assert.deepEqual(d.commandsRun, ['node --test', 'git status --short']);
    const read = s.messages.flatMap((m) => m.toolCalls || []).find((c) => c.name === 'read');
    assert.match(read?.output || '', /module\.exports/);
  });
});

describe('OpenCode parser', () => {
  /** @type {Awaited<ReturnType<typeof makeFakeHome>>} */
  let fake;
  before(async () => {
    fake = await makeFakeHome();
  });
  after(() => fake.cleanup());

  const matcher = () => ({ cwd: fake.project, root: fake.project, all: false, env: fake.env, matches: (c) => !!c && path.resolve(c).toLowerCase() === path.resolve(fake.project).toLowerCase() });

  test('legacy JSON storage', async () => {
    const refs = await parsers.opencode.list(matcher());
    const ref = refs.find((r) => r.id === 'ses_legacy0001');
    assert.ok(ref, 'legacy session listed');
    const s = await parsers.opencode.read(ref, { env: fake.env });
    assert.equal(s.title, 'Add pagination to /users');
    assert.deepEqual(texts(s).slice(0, 2), ['user:Add pagination to the /users endpoint', 'assistant:Added limit/offset pagination; lint still reports 2 problems.']);
    assert.ok(!allText(s).includes('SYNTHETIC'));
    const d = deriveFacts(s);
    assert.deepEqual(d.filesTouched, ['src/routes/users.js']);
    assert.deepEqual(d.commandsRun, ['npm run lint']);
    assert.deepEqual(d.todos.map((t) => t.status), ['completed', 'pending']);
    const bash = s.messages.flatMap((m) => m.toolCalls || []).find((c) => c.name === 'bash');
    assert.equal(bash?.isError, true);
    assert.equal(bash?.output, 'eslint: 2 problems');
  });

  test('SQLite v1 and v2 tables', async (t) => {
    if (!fake.hasSqlite) return t.skip('node:sqlite not available on this Node.js version');
    const refs = await parsers.opencode.list(matcher());
    assert.ok(!refs.some((r) => r.id === 'ses_v1child001'), 'subtask sessions are hidden');
    const v1 = await parsers.opencode.read(refs.find((r) => r.id === 'ses_v1demo0001'), { env: fake.env });
    assert.equal(v1.title, 'Cache the settings query');
    assert.equal(v1.model, 'big-pickle');
    assert.deepEqual(texts(v1), [
      'user:Cache the settings query in memory for 60 seconds',
      'assistant:Added src/cache.js with a 60s TTL map.',
      'user:Now invalidate it when settings are saved',
      'system:Agent error: Rate limit exceeded',
    ]);
    assert.ok(!allText(v1).includes('hidden opencode reasoning'));
    assert.deepEqual(deriveFacts(v1).filesTouched, ['src/cache.js']);
    assert.deepEqual(deriveFacts(v1).todos.map((x) => x.text), ['Add cache module', 'Invalidate on save']);

    const v2 = await parsers.opencode.read(refs.find((r) => r.id === 'ses_v2demo0001'), { env: fake.env });
    assert.equal(v2.model, 'gpt-5');
    assert.deepEqual(texts(v2), [
      'user:Upgrade the router to v7',
      'assistant:Updating the router config.',
      'user:! git diff --stat',
      'system:Summary of the earlier conversation:\nRouter upgrade started; routes file migrated.',
      'assistant:Inline content: migrated the remaining loaders.',
    ]);
    assert.ok(!allText(v2).includes('SYNTHETIC'));
    const d = deriveFacts(v2);
    assert.deepEqual(d.filesTouched, ['src/router.js']);
    assert.deepEqual(d.commandsRun, ['npm test', 'git diff --stat']);
  });
});
