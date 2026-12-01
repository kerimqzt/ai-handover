import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncate, oneLine, trimValue } from '../src/util/text.js';
import { detectAgent, readSession } from '../src/index.js';
import { pathsFromPatch, commandFromToolCall } from '../src/derive.js';
import { planLaunch, pointerPrompt } from '../src/launch.js';
import { placeFixture } from './helpers.js';

test('truncate never exceeds the limit and keeps head and tail', () => {
  const s = 'a'.repeat(5000) + 'TAIL';
  for (const max of [1, 10, 50, 99, 100, 101, 1000, 4999, 5004, 6000]) {
    const t = truncate(s, max, { tail: 20 });
    assert.ok(t.length <= max, `max ${max} gave ${t.length}`);
  }
  assert.match(truncate(s, 200, { tail: 10 }), /chars omitted.*TAIL$/);
  for (let max = 20; max < 80; max++) {
    for (const tail of [0, Math.floor(max / 2), max, max * 2]) {
      const t = truncate('y'.repeat(2000), max, { tail });
      assert.ok(t.length <= max, `max ${max} tail ${tail} gave ${t.length}`);
    }
  }
  assert.equal(truncate('short', 100), 'short');
});

test('oneLine and trimValue', () => {
  assert.equal(oneLine('a\n  b\tc', 100), 'a b c');
  assert.equal(oneLine('abcdef', 4), 'abc…');
  const v = trimValue({ content: 'x'.repeat(5000), nested: { deep: { deeper: { deepest: { x: 1 } } } } }, 100);
  assert.ok(v.content.length <= 100);
  assert.equal(typeof v.nested.deep.deeper.deepest, 'string');
});

test('apply_patch paths and shell argv unwrapping', () => {
  assert.deepEqual(pathsFromPatch('*** Begin Patch\n*** Update File: a.js\n*** Move to: b.js\n*** Add File: c.md\n*** Delete File: d.txt\n*** End Patch'), ['a.js', 'b.js', 'c.md', 'd.txt']);
  assert.equal(commandFromToolCall({ name: 'shell', input: { command: ['bash', '-lc', 'npm test'] } }), 'npm test');
  assert.equal(commandFromToolCall({ name: 'shell', input: { command: ['pwsh.exe', '-Command', 'Get-ChildItem'] } }), 'Get-ChildItem');
  assert.equal(commandFromToolCall({ name: 'exec_command', input: { cmd: 'ls -la' } }), 'ls -la');
  assert.equal(commandFromToolCall({ name: 'Read', input: { file_path: 'x' } }), undefined);
});

test('detectAgent recognises copied session files by content', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-handover-detect-'));
  try {
    const cases = {
      'claude/session.jsonl': 'claude',
      'codex/rollout-2026-11-30T09-00-00-019abc00-0000-7000-8000-000000000001.jsonl': 'codex',
      'gemini/session-2026-11-30T08-00-abcd1234.jsonl': 'gemini',
      'gemini/session-2025-10-01T12-00-ef567890.json': 'gemini',
      'pi/2026-11-30T07-00-00-000Z_019a0000-0000-7000-8000-000000000001.jsonl': 'pi',
    };
    let i = 0;
    for (const [rel, agent] of Object.entries(cases)) {
      const dest = path.join(tmp, `copy${i++}${path.extname(rel)}`);
      placeFixture(rel, dest, '/work/demo');
      assert.equal(await detectAgent(dest), agent, rel);
      const s = await readSession(dest);
      assert.equal(s.agent, agent);
      assert.ok(s.messages.length > 0);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('launch plan: inline brief when it fits, pointer prompt otherwise', () => {
  const small = planLaunch('codex', { brief: '# brief\nshort', briefRelPath: '.ai-handover/brief-1.md', binPath: process.platform === 'win32' ? 'C:\\bin\\codex.exe' : '/usr/bin/codex' });
  assert.equal(small.inline, true);
  assert.deepEqual(small.args, ['# brief\nshort']);
  const big = planLaunch('gemini', { brief: 'x'.repeat(200000), briefRelPath: '.ai-handover\\brief-1.md', binPath: null });
  assert.equal(big.inline, false);
  assert.deepEqual(big.args, ['-i', pointerPrompt('.ai-handover/brief-1.md')]);
  assert.match(big.display, /^gemini -i "Read the handoff brief in \.ai-handover\/brief-1\.md/);
  assert.doesNotMatch(pointerPrompt('.ai-handover/we"ird%name.md'), /["%]/);
  if (process.platform === 'win32') {
    const shim = planLaunch('opencode', { brief: 'short', briefRelPath: '.ai-handover/b.md', binPath: 'C:\\npm\\opencode.cmd' });
    assert.equal(shim.inline, false, '.cmd shims always get the one-line prompt');
    assert.equal(shim.isShim, true);
  }
});

test('home directory is not a project that contains everything below it', async () => {
  const { projectMatcher } = await import('../src/util/paths.js');
  const home = os.homedir();
  const m = projectMatcher(home);
  assert.equal(m.root, undefined);
  assert.equal(m.matches(home), true);
  assert.equal(m.matches(path.join(home, 'some', 'project')), false);
  const p = projectMatcher(path.join(home, 'not-a-git-repo-ai-handover-test'));
  assert.equal(p.matches(path.join(home, 'not-a-git-repo-ai-handover-test', 'sub')), true);
});

test('files touched are de-duplicated across slash styles and relative paths', async () => {
  const { deriveFacts, toBrief } = await import('../src/index.js');
  const cwd = 'C:\\p';
  const s = { agent: 'opencode', id: 'x', cwd, startedAt: '', updatedAt: '', file: 'f', messages: [{ role: 'assistant', text: '', toolCalls: [
    { name: 'edit', input: { filePath: 'C:\\p\\a.js' } },
    { name: 'edit', input: { filePath: 'C:/p/a.js' } },
    { name: 'apply_patch', input: { patchText: '*** Begin Patch\n*** Update File: a.js\n*** End Patch' } },
  ] }] };
  assert.deepEqual(deriveFacts(s).filesTouched, ['a.js']);
  const b = toBrief(s, { maxTokens: NaN });
  assert.ok(b.length <= 6000 * 4);
  assert.match(b, /Continue from here\./);
});
