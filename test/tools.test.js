import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolRegistry } from '@sci/core';

let root;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
});

const reg = (approve = async () => true) => new ToolRegistry({ workspaceRoot: root, approve });

test('write_file + read_file round trip', async () => {
  const r = reg();
  const w = await r.invoke('write_file', { path: 'a/b.txt', content: 'hello' });
  assert.ok(w.ok, w.output);
  const rd = await r.invoke('read_file', { path: 'a/b.txt' });
  assert.equal(rd.output, 'hello');
});

test('writing outside the workspace is blocked', async () => {
  const r = reg();
  const w = await r.invoke('write_file', { path: '../disari.txt', content: 'x' });
  assert.equal(w.ok, false);
  assert.match(w.output, /blocked/);
});

test('unapproved write is not performed', async () => {
  const r = reg(async () => false);
  const w = await r.invoke('write_file', { path: 'x.txt', content: 'x' });
  assert.equal(w.ok, false);
  await assert.rejects(fs.readFile(path.join(root, 'x.txt')));
});

test('run_command returns output', async () => {
  const r = reg();
  const out = await r.invoke('run_command', { command: 'echo hello' });
  assert.ok(out.ok, out.output);
  assert.match(out.output, /hello/);
});

test('run_command closes stdin so commands waiting for EOF do not hang', async () => {
  const r = reg();
  const t0 = Date.now();
  const out = await r.invoke('run_command', {
    command: `node -e "process.stdin.resume();process.stdin.on('end',()=>console.log('eof'))"`,
    timeoutMs: 500,
  });
  const elapsed = Date.now() - t0;
  assert.ok(out.ok, out.output);
  assert.match(out.output, /eof/);
  assert.doesNotMatch(out.output, /timeout/);
  assert.ok(elapsed < 10000, `finished without waiting for the timeout (${elapsed} ms)`);
});

test('run_command timeout kills the whole process tree', async (t) => {
  const r = reg();
  const t0 = Date.now();
  const out = await r.invoke('run_command', {
    command: `node -e "require('fs').writeFileSync('gc.pid',String(process.pid));setTimeout(()=>{},60000)"`,
    timeoutMs: 1500,
  });
  const elapsed = Date.now() - t0;
  assert.match(out.output, /timeout: 1500 ms/);
  assert.ok(elapsed < 15000, `timeout returns without waiting for the grandchild (${elapsed} ms)`);
  const pid = Number(await fs.readFile(path.join(root, 'gc.pid'), 'utf8'));
  t.after(() => {
    try {
      process.kill(pid);
    } catch {}
  });
  assert.ok(Number.isInteger(pid) && pid > 0, 'grandchild wrote its pid');
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'grandchild was killed with the shell');
});

test('run_command abort stops the running command tree', async (t) => {
  const r = reg();
  const ac = new AbortController();
  const pidFile = path.join(root, 'ab.pid');
  const t0 = Date.now();
  const p = r.invoke('run_command', {
    command: `node -e "require('fs').writeFileSync('ab.pid',String(process.pid));setTimeout(()=>{},60000)"`,
    timeoutMs: 60000,
  }, { signal: ac.signal });
  // Abort only once the command runs, so the test exercises a live process.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const ready = await fs.access(pidFile).then(() => true, () => false);
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  ac.abort();
  const out = await p;
  const elapsed = Date.now() - t0;
  assert.match(out.output, /\(aborted\)/);
  assert.ok(elapsed < 15000, `abort returns without waiting for the command (${elapsed} ms)`);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  t.after(() => {
    try {
      process.kill(pid);
    } catch {}
  });
  assert.ok(Number.isInteger(pid) && pid > 0, 'command wrote its pid');
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'command was killed on abort');
});

test('search_files searches content', async () => {
  const r = reg();
  const w = await r.invoke('write_file', { path: 'notes.md', content: 'quick fox\nscientific note' });
  assert.ok(w.ok, w.output);
  const s = await r.invoke('search_files', { pattern: 'fox' });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /notes\.md/);
});

test('edit_file replaces a single match', async () => {
  const r = reg();
  await r.invoke('write_file', { path: 'kod.js', content: 'const a = 1;\nconst b = 2;\n' });
  const e = await r.invoke('edit_file', { path: 'kod.js', oldText: 'const a = 1;', newText: 'const a = 42;' });
  assert.ok(e.ok, e.output);
  const rd = await r.invoke('read_file', { path: 'kod.js' });
  assert.match(rd.output, /const a = 42;/);
  assert.match(rd.output, /const b = 2;/);
});

test('edit_file errors on multiple matches, replaceAll changes all', async () => {
  const r = reg();
  await r.invoke('write_file', { path: 'c.txt', content: 'x y x' });
  const e1 = await r.invoke('edit_file', { path: 'c.txt', oldText: 'x', newText: 'z' });
  assert.equal(e1.ok, false);
  assert.match(e1.output, /2 times/);
  const e2 = await r.invoke('edit_file', { path: 'c.txt', oldText: 'x', newText: 'z', replaceAll: true });
  assert.ok(e2.ok, e2.output);
  const rd = await r.invoke('read_file', { path: 'c.txt' });
  assert.equal(rd.output, 'z y z');
});

test('edit_file errors when nothing matches', async () => {
  const r = reg();
  await r.invoke('write_file', { path: 'd.txt', content: 'abc' });
  const e = await r.invoke('edit_file', { path: 'd.txt', oldText: 'yok', newText: 'x' });
  assert.equal(e.ok, false);
  assert.match(e.output, /not found/);
});

test('edit_file writes newText literally when it contains dollar patterns', async () => {
  const r = reg();
  await r.invoke('write_file', { path: 'para.js', content: 'const x = 1;\nconst y = 2;\n' });
  const e1 = await r.invoke('edit_file', { path: 'para.js', oldText: '1', newText: '"$&"' });
  assert.ok(e1.ok, e1.output);
  const e2 = await r.invoke('edit_file', { path: 'para.js', oldText: '2', newText: '$1 $$ $`', replaceAll: true });
  assert.ok(e2.ok, e2.output);
  const rd = await r.invoke('read_file', { path: 'para.js' });
  assert.equal(rd.output, 'const x = "$&";\nconst y = $1 $$ $`;\n');
});
