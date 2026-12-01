import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toBrief, deriveFacts, estimateTokens } from '../src/index.js';
import { parseClaudeFile } from '../src/agents/index.js';
import { fixtureFile } from './helpers.js';

/** A large synthetic session: long prompts, many steps, big outputs. */
function bigSession(steps = 600) {
  const messages = [];
  const t = (i) => new Date(Date.UTC(2026, 10, 30, 8, 0, i)).toISOString();
  messages.push({ role: 'user', text: 'GOAL-START ' + 'Build the reporting module. '.repeat(40) + 'GOAL-END', timestamp: t(0) });
  for (let i = 1; i < steps; i++) {
    if (i % 50 === 0) messages.push({ role: 'user', text: `Intermediate request ${i}: ` + 'please also handle edge cases. '.repeat(30), timestamp: t(i) });
    messages.push({
      role: 'assistant',
      text: `Step ${i}: ` + 'implemented part of the feature and checked the output carefully. '.repeat(20),
      timestamp: t(i),
      toolCalls: [
        { name: 'Edit', input: { file_path: `/repo/src/module${i % 37}.js`, old_string: 'a', new_string: 'b' }, output: 'ok' },
        { name: 'Bash', input: { command: `npm test -- --grep case${i}` }, output: 'x'.repeat(1500) },
      ],
    });
  }
  messages.push({ role: 'user', text: 'LAST-REQUEST Please finish the CSV export and update the docs.', timestamp: t(steps) });
  messages.push({ role: 'assistant', text: 'FINAL-ANSWER-1 ' + 'Working on the CSV export now. '.repeat(10), timestamp: t(steps + 1) });
  messages.push({ role: 'assistant', text: 'FINAL-ANSWER-2 The exporter writes headers; quoting of commas is still missing.', timestamp: t(steps + 2), toolCalls: [{ name: 'Bash', input: { command: 'npm test' }, output: '3 failing' }] });
  return { agent: 'codex', id: 'synthetic-1', cwd: '/repo', startedAt: t(0), updatedAt: t(steps + 2), file: '/tmp/x.jsonl', messages, title: 'Reporting module' };
}

test('brief respects the token budget', () => {
  const s = bigSession();
  for (const maxTokens of [500, 1000, 2500, 6000, 12000]) {
    const b = toBrief(s, { maxTokens });
    assert.ok(b.length <= maxTokens * 4, `brief of ${b.length} chars exceeds ${maxTokens} tokens`);
    assert.ok(estimateTokens(b) <= maxTokens);
    assert.match(b, /Continue from here/);
  }
});

test('brief keeps first and last user messages and the final assistant messages', () => {
  const s = bigSession();
  const b = toBrief(s, { maxTokens: 6000 });
  assert.match(b, /GOAL-START/);
  assert.match(b, /GOAL-END/, 'first prompt is kept whole when it fits');
  assert.match(b, /LAST-REQUEST Please finish the CSV export and update the docs\./);
  assert.match(b, /FINAL-ANSWER-1/);
  assert.match(b, /FINAL-ANSWER-2 The exporter writes headers; quoting of commas is still missing\./);
  assert.match(b, /## Progress so far/);
  assert.match(b, /steps omitted/, 'middle is condensed');
  assert.match(b, /## Files touched/);
  assert.match(b, /## Commands run/);
  assert.match(b, /3 failing/, 'final tool output is shown');
  // order of sections
  const order = ['## Original goal', '## Latest user request', '## Progress so far', '## Where it stopped', '## Files touched', '## Commands run', '## Continue from here'].map((h) => b.indexOf(h));
  assert.deepEqual([...order].sort((a, c) => a - c), order);
});

test('brief is deterministic', () => {
  const s = bigSession(120);
  assert.equal(toBrief(s, { maxTokens: 3000 }), toBrief(s, { maxTokens: 3000 }));
});

test('brief for a real-shaped fixture session', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-handover-brief-'));
  try {
    const cwd = process.platform === 'win32' ? 'C:\\work\\demo-app' : '/work/demo-app';
    const s = await parseClaudeFile(fixtureFile('claude/session.jsonl', cwd, tmp));
    const b = toBrief(s, { target: 'codex' });
    assert.match(b, /^# Handoff brief: Add dark mode toggle/);
    assert.match(b, /\*\*Claude Code\*\* session/);
    assert.match(b, /git branch `feature\/dark-mode`/);
    assert.match(b, /## Open TODOs/);
    assert.match(b, /- \[x\] Add toggle markup/);
    assert.match(b, /- \[ \] Persist choice in localStorage _\(in progress\)_/);
    assert.match(b, /`src\/theme\.css`/);
    assert.match(b, /Usage limit reached/);
    assert.match(b, /You \(Codex CLI\) are taking over this task from Claude Code/);
    assert.ok(!b.includes('secret reasoning'));
    assert.deepEqual(deriveFacts(s).commandsRun, ['npm test']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('brief handles empty and unanswered sessions', () => {
  const empty = { agent: 'pi', id: 'e', cwd: '/x', startedAt: '', updatedAt: '', file: 'f', messages: [] };
  assert.match(toBrief(empty), /No user prompt was recorded/);
  const unanswered = { ...empty, messages: [{ role: 'user', text: 'Do the thing' }] };
  assert.match(toBrief(unanswered), /had not been answered yet/);
});

test('truncated code fences are closed inside quotes', () => {
  const s = { agent: 'claude', id: 'f', cwd: '/x', startedAt: '', updatedAt: '', file: 'f', messages: [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'Here:\n```js\n' + 'const a = 1;\n'.repeat(3000) + '```\nDone.' }] };
  const b = toBrief(s, { maxTokens: 1000 });
  const fences = b.split('\n').filter((l) => /^>?\s*```/.test(l)).length;
  assert.equal(fences % 2, 0);
});

test('budget holds for texts made of many short lines', () => {
  const lines = Array.from({ length: 8000 }, (_, i) => String(i % 10)).join('\n');
  const s = { agent: 'gemini', id: 'l', cwd: '/x', startedAt: '', updatedAt: '', file: 'f', messages: [{ role: 'user', text: lines }, { role: 'assistant', text: lines }, { role: 'user', text: lines }, { role: 'assistant', text: lines }] };
  for (const maxTokens of [500, 2000, 6000]) {
    const b = toBrief(s, { maxTokens });
    assert.ok(b.length <= maxTokens * 4, `${b.length} > ${maxTokens * 4}`);
    assert.match(b, /## Continue from here/);
  }
});
