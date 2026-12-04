import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list_dir, search_files, read_file, write_file } from '../packages/core/src/tools/fs-tools.js';
import { run_command } from '../packages/core/src/tools/shell-tool.js';
import { python_eval, csv_stats } from '../packages/core/src/science/sci-tools.js';

async function tmpRoot(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

const nodeSleep = (ms) => `node -e "setTimeout(()=>{},${ms})"`;

test('list_dir renders directories, file sizes, symlinks and large listings', async (t) => {
  const root = await tmpRoot(t, 'sciagent-fs-');
  await fs.writeFile(path.join(root, 'a.txt'), 'hello');
  await fs.mkdir(path.join(root, 'sub'));
  let symlinkCreated = false;
  try {
    await fs.symlink('a.txt', path.join(root, 'link.txt'));
    symlinkCreated = true;
  } catch {}
  await fs.mkdir(path.join(root, 'many'));
  const names = Array.from({ length: 501 }, (_, i) => `f${i}.txt`);
  await Promise.all(names.map((n) => fs.writeFile(path.join(root, 'many', n), 'x')));

  const out = await list_dir.execute({ path: '.' }, { workspaceRoot: root });
  assert.match(out, /sub\//);
  assert.match(out, /a\.txt \(\d+ bytes\)/);
  if (symlinkCreated) assert.match(out, /link\.txt \(link; not followed\)/);
  const many = await list_dir.execute({ path: 'many' }, { workspaceRoot: root });
  assert.match(many, /\.\.\.\(501 entries total\)/);
  assert.equal(many.split('\n').length, 501);
});

test('search_files falls back to a literal pattern, recurses and can match file names only', async (t) => {
  const root = await tmpRoot(t, 'sciagent-search-');
  await fs.writeFile(path.join(root, 'a.txt'), 'alpha\nneedle here\nomega');
  await fs.mkdir(path.join(root, 'sub'));
  await fs.writeFile(path.join(root, 'sub', 'inner.txt'), 'deep needle');
  await fs.writeFile(path.join(root, 'plain.txt'), 'nothing');
  await fs.writeFile(path.join(root, 'weird[1].txt'), 'brackets');

  const hit = await search_files.execute({ pattern: 'needle' }, { workspaceRoot: root });
  assert.match(hit, /a\.txt:2: needle here/);
  assert.match(hit, /sub\/inner\.txt:1: deep needle/);

  const namesOnly = await search_files.execute({ pattern: 'inner', content: false }, { workspaceRoot: root });
  assert.equal(namesOnly, 'sub/inner.txt (file name)');

  const invalid = await search_files.execute({ pattern: 'weird[', content: false }, { workspaceRoot: root });
  assert.equal(invalid, 'weird[1].txt (file name)');
});

test('search_files survives unreadable subdirectories', async (t) => {
  const root = await tmpRoot(t, 'sciagent-search2-');
  await fs.mkdir(path.join(root, 'blocked'));
  await fs.writeFile(path.join(root, 'ok.txt'), 'fine');
  const original = fsp.readdir;
  fsp.readdir = async (dir, opts) => {
    if (String(dir).endsWith(`${path.sep}blocked`) || String(dir).endsWith('/blocked')) throw new Error('EACCES');
    return original.call(fsp, dir, opts);
  };
  try {
    const out = await search_files.execute({ pattern: 'fine' }, { workspaceRoot: root });
    assert.match(out, /ok\.txt:1: fine/);
  } finally {
    fsp.readdir = original;
  }
});

test('run_command abort on a fake win32 platform uses taskkill and finishes immediately', async (t) => {
  const root = await tmpRoot(t, 'sciagent-shell-');
  // With process.platform faked to win32, spawn(shell:true) resolves the shell
  // through ComSpec/cmd.exe. A portable stand-in keeps this test independent of
  // a real Windows host: on Linux CI plain cmd.exe does not exist (ENOENT).
  // A real Windows host already has cmd.exe and taskkill, and a `#!` script
  // named cmd.exe is not a PE image there (spawn UNKNOWN), so the stand-in is
  // only installed on POSIX.
  const hostIsWindows = process.platform === 'win32';
  const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-cmd-'));
  const cmdShim = path.join(shimDir, 'cmd.exe');
  await fs.writeFile(cmdShim, `#!${process.execPath}\nsetTimeout(()=>{},500);\n`, { mode: 0o755 });
  t.after(() => fs.rm(shimDir, { recursive: true, force: true }));
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalPath = process.env.PATH;
  const originalComspec = [process.env.ComSpec, process.env.comspec];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  if (!hostIsWindows) {
    process.env.PATH = `${shimDir}${path.delimiter}${originalPath}`;
    process.env.ComSpec = cmdShim;
    process.env.comspec = cmdShim;
  }
  try {
    const ac = new AbortController();
    const pending = run_command.execute({ command: nodeSleep(400), timeoutMs: 60000 }, { workspaceRoot: root, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const out = await pending;
    assert.match(out, /\(aborted\)/);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    process.env.PATH = originalPath;
    if (originalComspec[0] === undefined) delete process.env.ComSpec; else process.env.ComSpec = originalComspec[0];
    if (originalComspec[1] === undefined) delete process.env.comspec; else process.env.comspec = originalComspec[1];
  }
});

test('run_command falls back to child.kill and poll-exit when process.kill throws', async (t) => {
  const root = await tmpRoot(t, 'sciagent-shell2-');
  const originalKill = process.kill;
  process.kill = () => { throw new Error('EPERM'); };
  try {
    const ac = new AbortController();
    const pending = run_command.execute({ command: nodeSleep(400), timeoutMs: 60000 }, { workspaceRoot: root, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const out = await pending;
    assert.match(out, /exit code: \?\n\(aborted\)/);
  } finally {
    process.kill = originalKill;
  }
});

test('run_command reports a timeout when the command tree is killed', async (t) => {
  const root = await tmpRoot(t, 'sciagent-shell3-');
  const out = await run_command.execute({ command: nodeSleep(800), timeoutMs: 80 }, { workspaceRoot: root });
  assert.match(out, /\(timeout: 80 ms\)/);
});

test('python_eval aborts via the fake win32 taskkill branch', async (t) => {
  const root = await tmpRoot(t, 'sciagent-py-');
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const ac = new AbortController();
    const pending = python_eval.execute({ code: 'import time; time.sleep(0.4)', timeoutMs: 60000 }, { workspaceRoot: root, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const out = await pending;
    assert.match(out, /\(aborted\)/);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('python_eval falls back to child.kill when group signalling fails', async (t) => {
  const root = await tmpRoot(t, 'sciagent-py2-');
  const originalKill = process.kill;
  process.kill = () => { throw new Error('EPERM'); };
  try {
    const ac = new AbortController();
    const pending = python_eval.execute({ code: 'import time; time.sleep(0.4)', timeoutMs: 60000 }, { workspaceRoot: root, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const out = await pending;
    assert.match(out, /\(aborted\)/);
  } finally {
    process.kill = originalKill;
  }
});

test('python_eval timeout kills a sleeping interpreter', async (t) => {
  const root = await tmpRoot(t, 'sciagent-py3-');
  const out = await python_eval.execute({ code: 'import time; time.sleep(0.6)', timeoutMs: 60 }, { workspaceRoot: root });
  assert.match(out, /\(timeout: 60 ms\)/);
});

test('csv_stats reports a requested column that does not exist', async (t) => {
  const root = await tmpRoot(t, 'sciagent-csv-');
  await fs.writeFile(path.join(root, 'data.csv'), 'a,b\n1,2\n3,4\n');
  const out = await csv_stats.execute({ path: 'data.csv', columns: ['missing'] }, { workspaceRoot: root });
  assert.match(out, /missing: column not found/);
});

test('fs helpers still read and write regular files', async (t) => {
  const root = await tmpRoot(t, 'sciagent-fs2-');
  const written = await write_file.execute({ path: 'dir/x.txt', content: 'abc' }, { workspaceRoot: root });
  assert.match(written, /dir\/x\.txt written \(3 bytes\)/);
  const read = await read_file.execute({ path: 'dir/x.txt' }, { workspaceRoot: root });
  assert.equal(read, 'abc');
});
