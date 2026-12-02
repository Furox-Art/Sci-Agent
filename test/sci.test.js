import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_CONFIG, createRegistry, getPlugin, listPlugins, createProvider } from '@sci/core';

// Detect Python independently of PATH using the same resolver as pybridge.
import { resolvePython } from '../packages/core/src/science/pybridge.js';

test('sci-tools is registered and its tools load', () => {
  assert.ok(listPlugins().some((p) => p.name === 'sci-tools'));
  assert.ok(getPlugin('sci-tools').systemPrompt.includes('python_eval'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  const r = createRegistry({ cfg });
  const names = r.tools.map((t) => t.name);
  assert.ok(names.includes('python_eval'));
  assert.ok(names.includes('csv_stats'));
});

test('csv_stats computes descriptive statistics', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  await fs.writeFile(path.join(root, 'weather.csv'), 'x,y,label\n1,10,a\n2,20,b\n3,40,c\n', 'utf8');
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-tools'], policies: DEFAULT_CONFIG.policies },
  });
  const s = await r.invoke('csv_stats', { path: 'weather.csv' });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /x: n=3, mean=2\.0000/);
  assert.match(s.output, /y: n=3, mean=23\.3333/);
  assert.match(s.output, /max=40/);
  assert.match(s.output, /label: no numeric data/);
});

const pyExe = resolvePython();
const pyCheck = pyExe ? spawnSync(pyExe, ['-I', '-c', 'print(1)'], { timeout: 15000 }) : { status: -1 };
const hasPython = pyCheck.status === 0;

test('python_eval returns output', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-tools'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const s = await r.invoke('python_eval', { code: 'print(6*7)' });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /42/);
});

test('python_eval closes stdin so scripts waiting for EOF do not hang', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-tools'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const t0 = Date.now();
  const s = await r.invoke('python_eval', { code: 'import sys; print(repr(sys.stdin.read()))', timeoutMs: 500 });
  assert.ok(s.ok, s.output);
  assert.match(s.output, /''/);
  assert.doesNotMatch(s.output, /timeout/);
  assert.ok(Date.now() - t0 < 10000, `finished without waiting for the timeout (${Date.now() - t0} ms)`);
});

test('python_eval abort stops the running script', { skip: hasPython ? false : 'Python is not installed' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-'));
  const r = createRegistry({
    cfg: { agent: { workspaceRoot: root }, plugins: ['sci-tools'], policies: DEFAULT_CONFIG.policies },
    approve: async () => true,
  });
  const ac = new AbortController();
  const t0 = Date.now();
  const p = r.invoke('python_eval', { code: 'import time; time.sleep(5); print(1)' }, { signal: ac.signal });
  await new Promise((resolve) => setTimeout(resolve, 500));
  ac.abort();
  const s = await p;
  assert.match(s.output, /\(aborted\)/);
  assert.ok(Date.now() - t0 < 4000, `abort returns without waiting for the script (${Date.now() - t0} ms)`);
});
