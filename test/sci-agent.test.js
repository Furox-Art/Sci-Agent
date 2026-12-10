import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_CONFIG, createRegistry } from '@sci/core';
import { resolvePython } from '../packages/core/src/science/pybridge.js';
import { sra_cli, polyguard_cli, polyglot_cli } from '../packages/core/src/science/sci-agent.js';

const pyExe = resolvePython();
const hasPython = pyExe && spawnSync(pyExe, ['-I', '-c', 'print(1)'], { timeout: 15000 }).status === 0;

let hasAxiomize = false;
let hasCds2 = false;
if (hasPython) {
  hasAxiomize = spawnSync(pyExe, ['-I', '-c', 'import axiomize'], { timeout: 30000 }).status === 0;
  hasCds2 = spawnSync(pyExe, ['-I', '-c', 'import cds2'], { timeout: 30000 }).status === 0;
}

function makeRegistry(root) {
  return createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: DEFAULT_CONFIG.plugins, policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
}

test('scientific_compute reports installed packages and computes a result', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = makeRegistry(root);
  const s = await r.invoke('scientific_compute', { code: 'print(round(6*7, 3)); print(__import__("numpy").__version__.split(".")[0])' });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /LOADED PACKAGES: /);
  assert.match(s.output, /LOADED PACKAGES:.*numpy/);
  assert.match(s.output, /42/);
});

test('axiomize_cli lists capabilities', { skip: hasAxiomize ? false : 'axiomize is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = makeRegistry(root);
  const s = await r.invoke('axiomize_cli', { args: ['capabilities'] });
  assert.ok(s.ok || /usage|command/i.test(s.output), s.output.slice(0, 400));
  assert.doesNotMatch(s.output, /Traceback \(most recent call last\)/);
  assert.ok(s.output.trim().length > 20);
});

test('cds2_cli info subcommand works', { skip: hasCds2 ? false : 'cds2 is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = makeRegistry(root);
  const s = await r.invoke('cds2_cli', { args: ['info'] });
  assert.ok(s.ok || /usage|info/i.test(s.output), s.output.slice(0, 400));
  assert.doesNotMatch(s.output, /Traceback \(most recent call last\)/);
});

test('python_eval resolves Python independently of PATH', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = makeRegistry(root);
  const s = await r.invoke('python_eval', { code: 'print("ok-pybridge")' });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /ok-pybridge/);
});

test('sra_cli --help usage verir', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-furox'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const s = await r.invoke('sra_cli', { args: ['--help'] });
  assert.doesNotMatch(s.output, /Traceback \(most recent call last\)/);
  assert.ok(/usage/i.test(s.output) || /Error: 'sra' not found/.test(s.output), s.output.slice(0, 300));
});

test('polyguard_cli --help usage verir', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-furox'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const s = await r.invoke('polyguard_cli', { args: ['--help'] });
  assert.doesNotMatch(s.output, /Traceback \(most recent call last\)/);
  assert.ok(/usage/i.test(s.output) || /Error: 'polyguard' not found/.test(s.output), s.output.slice(0, 300));
});

test('polyglot_cli --help usage verir', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-furox'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const s = await r.invoke('polyglot_cli', { args: ['--help'] });
  assert.doesNotMatch(s.output, /Traceback \(most recent call last\)/);
  assert.ok(/usage/i.test(s.output) || /Error: 'polyglot-python' not found/.test(s.output), s.output.slice(0, 300));
});

test('scientific_compute gives the child an immediately-EOF stdin (real Python sys.stdin.read exits 0)', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-stdin-'));
  const r = makeRegistry(root);
  const timeoutMs = 60_000;
  const t0 = Date.now();
  const s = await r.invoke('scientific_compute', {
    code: 'import sys\ndata = sys.stdin.read()\nprint("STDIN_LEN", len(data))\n',
    timeoutMs,
  });
  const elapsed = Date.now() - t0;
  assert.ok(s.ok, s.output);
  // The real child read EOF (empty read), exited 0 and never waited for the timer.
  assert.match(s.output, /^STDIN_LEN 0$/m);
  assert.match(s.output, /^exit code: 0$/m);
  assert.doesNotMatch(s.output, /\(timeout: \d+ ms\)/);
  assert.ok(elapsed < timeoutMs, `child finished before the timeout (${elapsed} ms of ${timeoutMs} ms)`);
});

test('scientific_compute still reports the timeout for a genuinely long-running child', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-timeout-'));
  const r = makeRegistry(root);
  const timeoutMs = 3000;
  const t0 = Date.now();
  const s = await r.invoke('scientific_compute', { code: 'import time\ntime.sleep(120)\n', timeoutMs });
  const elapsed = Date.now() - t0;
  assert.match(s.output, /^\(timeout: 3000 ms\)$/m);
  assert.doesNotMatch(s.output, /^exit code: 0$/m);
  assert.ok(elapsed >= timeoutMs, `the timer fired (${elapsed} ms)`);
});

