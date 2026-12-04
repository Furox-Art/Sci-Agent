// eq-layer transport detection is memoized per module instance and every case
// needs a different (sometimes throwing) child_process.spawn, so each scenario
// runs in a fresh child process. Child-process coverage is merged into the
// parent report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const eqUrl = new URL('../packages/core/src/eq/eq-layer.js', import.meta.url).href;

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-eq-'));
// Fake interpreter plus the eq-layer console script installed next to it
// (Scripts/bin lookup falls back to the interpreter directory itself).
const fakePython = path.join(root, 'fakepy');
const fakeEq = path.join(root, 'eq-layer');
await fs.writeFile(fakePython, '');
await fs.writeFile(fakeEq, '');
// Console script reachable only through PATH.
const pathBin = path.join(root, 'path-bin');
await fs.mkdir(pathBin);
await fs.writeFile(path.join(pathBin, 'eq-layer'), '');

const driver = path.join(root, 'driver.mjs');
await fs.writeFile(driver, `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

const { EventEmitter } = await import('node:events');
const { PassThrough } = await import('node:stream');

const mode = process.argv[2];
const killed = { count: 0 };

// Accelerate the 20 s subprocess timeout so the suite stays fast.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 20_000 ? 0 : ms, ...args);

function childFrom({ data = '', never = false } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { killed.count += 1; };
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  queueMicrotask(() => {
    if (data) child.stdout.write(data);
    if (!never) child.emit('close', 0);
  });
  return child;
}
const route = (obj) => JSON.stringify(obj);
const steer = (text, policy) => route(policy ? { system_instruction: text, policy } : { system_instruction: text });

let factory;
switch (mode) {
  case 'spawn-throw':
    factory = () => { throw new Error('spawn failed'); };
    break;
  case 'portable':
    factory = () => childFrom({ data: steer('Answer carefully.', { name: 'careful', register: 'formal' }) });
    break;
  case 'cached-failure': {
    const scripts = [{ data: steer('Steer once.') }, { data: steer('Steer once.') }, { data: '' }, { data: '' }];
    factory = () => childFrom(scripts.shift());
    break;
  }
  case 'last-line':
    factory = () => childFrom({ data: 'warning: something\\n' + steer('Use the last line.') });
    break;
  case 'timeout':
    factory = () => childFrom({ never: true });
    break;
  case 'unexpected':
    // No stdout object at all: runProcess throws while wiring listeners and
    // the outer catch in buildSteering has to swallow it.
    factory = () => ({ stdin: { end() {}, on() {}, destroy() {} }, stderr: { on() {}, destroy() {} }, kill() {}, on() {} });
    break;
  case 'cli':
    factory = (cmd) => (cmd === process.env.SCI_AGENT_PYTHON
      ? childFrom({ data: 'not json at all' })
      : childFrom({ data: steer('CLI steering.') }));
    break;
  case 'path-cli':
    factory = () => childFrom({ data: steer('PATH steering.') });
    break;
  default:
    factory = () => childFrom({ data: '' });
}

const original = cp.spawn;
cp.spawn = factory;
syncBuiltinESMExports();
const eq = await import(process.env.EQ_URL);

const results = {};
try {
  const ask = (content) => eq.buildSteering({ messages: [{ role: 'user', content }] });
  if (mode === 'disabled') {
    results.first = await ask('hello');
  } else if (mode === 'no-user') {
    results.first = await eq.buildSteering({ messages: [{ role: 'assistant', content: 'hello' }] });
  } else {
    results.first = await ask('hi');
    results.second = await ask('again');
  }
} finally {
  cp.spawn = original;
  syncBuiltinESMExports();
}
results.killed = killed.count;
console.log('EQRESULT ' + JSON.stringify(results));
`);

const run = (mode, env = {}) => {
  // Keep NODE_V8_COVERAGE so child-process coverage is merged into the report,
  // but scrub every PATH spelling so no real interpreter is probed accidentally.
  const base = { ...process.env, EQ_URL: eqUrl };
  for (const key of Object.keys(base)) {
    if (key.toLowerCase() === 'path') delete base[key];
    // A host interpreter discovered through these variables would satisfy the
    // 'portable' transport and hide the console-script paths under test.
    if (/^(sci_agent_python|localappdata|programfiles|programw6432)$/.test(key.toLowerCase())) delete base[key];
  }
  const out = execFileSync(process.execPath, [driver, mode], {
    env: { ...base, PATH: '', ...env },
    encoding: 'utf8',
  });
  const line = out.split(/\r?\n/).find((l) => l.startsWith('EQRESULT '));
  assert.ok(line, `driver produced no result: ${out}`);
  return JSON.parse(line.slice('EQRESULT '.length));
};

test('eq-layer buildSteering returns null when spawning fails completely', () => {
  const out = run('spawn-throw', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first, null);
});

test('eq-layer uses the portable transport and accumulates stdout data', () => {
  const out = run('portable', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first.source, 'portable');
  assert.match(out.first.steering, /\[eq-layer\] politika: careful \(formal\)/);
  assert.match(out.first.steering, /Answer carefully\./);
  assert.equal(out.second.source, 'portable', 'cached transport is reused');
});

test('eq-layer returns null when a cached transport produces no steering', () => {
  const out = run('cached-failure', { SCI_AGENT_PYTHON: fakePython });
  assert.ok(out.first, 'first turn detects the transport');
  assert.equal(out.second, null);
});

test('eq-layer parses the last line when stdout has warnings before the JSON', () => {
  const out = run('last-line', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first.source, 'portable');
  assert.match(out.first.steering, /Use the last line\./);
  assert.match(out.first.steering, /^\[eq-layer\] steering:/);
});

test('eq-layer times out a hanging subprocess instead of rejecting', () => {
  const out = run('timeout', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first, null);
  assert.equal(out.second, null);
  assert.ok(out.killed >= 1, 'hanging subprocess is killed');
});

test('eq-layer catches unexpected subprocess exceptions and warns once', () => {
  const out = run('unexpected', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first, null);
  assert.equal(out.second, null);
});

test('eq-layer falls back to the console script found next to the interpreter', () => {
  const out = run('cli', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first.source, 'cli');
  assert.match(out.first.steering, /CLI steering\./);
  assert.equal(out.second.source, 'cli');
});

test('eq-layer finds the console script through PATH when the interpreter is unknown', () => {
  const out = run('path-cli', { SCI_AGENT_PYTHON: path.join(root, 'no-such-interpreter'), PATH: pathBin });
  assert.equal(out.first.source, 'cli');
  assert.match(out.first.steering, /PATH steering\./);
});

test('eq-layer warns and disables itself when no transport is available', () => {
  const out = run('not-found', { SCI_AGENT_PYTHON: path.join(root, 'no-such-interpreter'), PATH: '' });
  assert.equal(out.first, null);
  assert.equal(out.second, null, 'missing transport is cached');
});

test('eq-layer honours SCI_AGENT_EQ_DISABLE=1', () => {
  const out = run('disabled', { SCI_AGENT_EQ_DISABLE: '1' });
  assert.equal(out.first, null);
});

test('eq-layer skips conversations without a user message', () => {
  const out = run('no-user', { SCI_AGENT_PYTHON: fakePython });
  assert.equal(out.first, null);
});
