import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { molar_mass } from '../packages/core/src/science/sci-chem.js';
import { unit_convert } from '../packages/core/src/science/sci-extra.js';
import { matrix_ops } from '../packages/core/src/science/sci-data.js';
import { edit_file, readSafeText, write_file } from '../packages/core/src/tools/fs-tools.js';
import { run_command } from '../packages/core/src/tools/shell-tool.js';
import { python_eval } from '../packages/core/src/science/sci-tools.js';
import { scientific_compute } from '../packages/core/src/science/sci-agent.js';
import { plan_audit, runProcess } from '../packages/core/src/science/sci-audit.js';
import { lit_pdf_provenance } from '../packages/core/src/science/sci-lit-extra.js';
import { buildSystemPrompt, scanClaims } from '../packages/core/src/agent.js';
import { OpenAICompatProvider } from '../packages/core/src/provider.js';
import { githubSkillUrl, parseSkillMd } from '../packages/core/src/skills.js';
import { assertNotSymlink, persistSkillSources } from '../packages/cli/src/repl.js';
import { NativeAcpSession } from '../packages/cli/src/acp-client.js';
import { resolvePython } from '../packages/core/src/science/pybridge.js';

const pyExe = resolvePython();
const hasPython = Boolean(pyExe && spawnSync(pyExe, ['-I', '-c', 'print(1)'], { timeout: 15000 }).status === 0);
const noPython = { skip: hasPython ? false : 'Python is not installed' };
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lessonGatePy = path.join(repoRoot, 'packages/core/src/science/vendor/lesson-gate/lesson_gate.py');

async function tmpWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-regression-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('molar_mass rejects excessive nesting and count overflow instead of Infinity/stack overflow', async () => {
  const deep = '('.repeat(150) + 'H' + ')9'.repeat(150);
  await assert.rejects(molar_mass.execute({ formula: deep }), /nesting|too deep/i);
  let overflow = 'H';
  for (let i = 0; i < 40; i++) overflow = `(${overflow})9`;
  await assert.rejects(molar_mass.execute({ formula: overflow }), /overflow|too large|not finite/i);
  await assert.rejects(molar_mass.execute({ formula: '100000000H2\u00B7100000000H2' }), /overflow/i);
  await assert.rejects(molar_mass.execute({ formula: '9007199254740991H\u00B7H' }), /overflow/i);
  assert.match(await molar_mass.execute({ formula: 'H2O' }), /18\.0/);
});

test('write_file validates content type before truncating; edit_file rejects non-string texts', async (t) => {
  const root = await tmpWorkspace(t);
  await fs.writeFile(path.join(root, 'a.txt'), 'original');
  await assert.rejects(write_file.execute({ path: 'a.txt', content: 123 }, { workspaceRoot: root }), /content.*string/i);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'original');
  await assert.rejects(edit_file.execute({ path: 'a.txt', oldText: 123, newText: 'x' }, { workspaceRoot: root }), /oldText.*string/i);
  await assert.rejects(edit_file.execute({ path: 'a.txt', oldText: 'original', newText: { x: 1 } }, { workspaceRoot: root }), /newText.*string/i);
  await assert.rejects(edit_file.execute({ path: 'a.txt', oldText: 'original', newText: 'x', replaceAll: 'yes' }, { workspaceRoot: root }), /replaceAll.*boolean/i);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'original');
});

test('unit_convert and matrix_ops reject coerced values and non-finite results', async () => {
  for (const value of [null, true, '2', '']) {
    await assert.rejects(unit_convert.execute({ value, from: 'km', to: 'm' }), /valid numeric/i, String(value));
  }
  await assert.rejects(unit_convert.execute({ value: 1e308, from: 'km', to: 'm' }), /finite|overflow/i);
  assert.match(await unit_convert.execute({ value: 2, from: 'km', to: 'm' }), /2000 m/);
  await assert.rejects(matrix_ops.execute({ op: 'det', a: [[null, true], ['2', '']] }), /non-numeric/i);
  await assert.rejects(matrix_ops.execute({ op: 'det', a: [[[]]] }), /non-numeric/i);
});

test('negative timeoutMs falls back to the default instead of labelling output with it', async (t) => {
  const root = await tmpWorkspace(t);
  const py = await python_eval.execute({ code: 'print(4242)', timeoutMs: -1000 }, { workspaceRoot: root });
  assert.match(py, /4242/);
  assert.doesNotMatch(py, /timeout: -1000/);
  const cmd = await run_command.execute({ command: 'echo ok-positive', timeoutMs: -1000 }, { workspaceRoot: root });
  assert.match(cmd, /ok-positive/);
  assert.doesNotMatch(cmd, /timeout: -1000/);
}, noPython);

test('scientific_compute rejects negative timeout and honours AbortSignal mid-flight', async (t) => {
  const root = await tmpWorkspace(t);
  const fast = await scientific_compute.execute({ code: 'print(777)', timeoutMs: -1000 }, { workspaceRoot: root });
  assert.match(fast, /777/);
  assert.doesNotMatch(fast, /timeout: -1000/);
  const controller = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const out = await scientific_compute.execute(
      { code: 'import time\ntime.sleep(30)\n', timeoutMs: 60000 },
      { workspaceRoot: root, signal: controller.signal },
    );
    assert.match(out, /aborted/);
    assert.ok(Date.now() - started < 20000, 'abort must stop the child promptly');
  } finally {
    clearTimeout(timer);
  }
}, noPython);

test('plan-audit bridge runProcess honours AbortSignal; cli timeout validation applies', async (t) => {
  const root = await tmpWorkspace(t);
  const controller = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const res = await runProcess(pyExe, ['-I', '-c', 'import time; time.sleep(30)'], {
      cwd: root,
      timeout: 60000,
      signal: controller.signal,
    });
    assert.match(res.output, /aborted/);
    assert.ok(Date.now() - started < 20000, 'abort must stop the child promptly');
  } finally {
    clearTimeout(timer);
  }
  const help = await plan_audit.execute({ args: ['--help'], timeoutMs: -1000 }, { workspaceRoot: root });
  assert.match(help, /usage/i);
  assert.doesNotMatch(help, /timeout: -1000/);
}, noPython);

test('runProcess honours an already-aborted signal without spawning', async (t) => {
  const root = await tmpWorkspace(t);
  const controller = new AbortController();
  controller.abort();
  const res = await runProcess(pyExe, ['-I', '-c', 'print(1)'], { cwd: root, timeout: 60000, signal: controller.signal });
  assert.match(res.output, /aborted/);
  const out = await scientific_compute.execute({ code: 'print(1)' }, { workspaceRoot: root, signal: controller.signal });
  assert.match(out, /aborted/);
}, noPython);

test('readSafeText refuses oversized files before reading them whole', async (t) => {
  const root = await tmpWorkspace(t);
  await fs.writeFile(path.join(root, 'big.txt'), Buffer.alloc(10_000_001, 120));
  await assert.rejects(readSafeText(root, 'big.txt'), /too large/i);
});

test('lit_pdf_provenance requires a genuine integer page_number', async () => {
  for (const page_number of [1.9, true, '2', null]) {
    const out = await lit_pdf_provenance.execute(
      { page_number, quote: 'some quote', pdf_base64: 'JVBERi0xLjQK' },
      {},
    );
    assert.match(out, /Error: page_number must be an integer/, String(page_number));
  }
});

test('CLAIM declared offsets point at the passage, not inside the CLAIM: prefix', () => {
  const [claim] = scanClaims('CLAIM: M [E1]');
  assert.equal(claim.snippet, 'M');
  assert.equal(claim.start, 7);
  assert.equal(claim.end, 8);
});

test('plugin systemPrompt extensions reach the built system prompt', () => {
  const withTools = buildSystemPrompt({ agent: { workspaceRoot: '/tmp/ws' }, plugins: ['sci-tools'] });
  assert.match(withTools, /Scientific mode: verify numerical computations with python_eval/);
  const bare = buildSystemPrompt({ agent: { workspaceRoot: '/tmp/ws' }, plugins: [] });
  assert.doesNotMatch(bare, /Scientific mode:/);
});

test('duplicate JSON keys in provider tool arguments degrade to the _raw sentinel', async () => {
  const provider = new OpenAICompatProvider({
    baseUrl: 'http://x/v1',
    model: 'm',
    stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '', tool_calls: [{ id: '1', function: { name: 'read_file', arguments: '{"path":"a.txt","path":"b.txt"}' } }] } }],
      }),
    }),
  });
  const res = await provider.chat({ messages: [] });
  assert.deepEqual(res.toolCalls[0].arguments, { _raw: '{"path":"a.txt","path":"b.txt"}' });
  const nested = new OpenAICompatProvider({
    baseUrl: 'http://x/v1',
    model: 'm',
    stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '', tool_calls: [{ id: '1', function: { name: 't', arguments: '{"a":[1,{"x":"say \\"hi\\"", "y":true}],"b":null}' } }] } }],
      }),
    }),
  });
  assert.deepEqual((await nested.chat({ messages: [] })).toolCalls[0].arguments, { a: [1, { x: 'say "hi"', y: true }], b: null });
  const nestedDup = new OpenAICompatProvider({
    baseUrl: 'http://x/v1',
    model: 'm',
    stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '', tool_calls: [{ id: '1', function: { name: 't', arguments: '{"a":{"x":1,"x":2}}' } }] } }],
      }),
    }),
  });
  assert.deepEqual((await nestedDup.chat({ messages: [] })).toolCalls[0].arguments, { _raw: '{"a":{"x":1,"x":2}}' });
});

test('githubSkillUrl validates owner/repo/subpath segments; duplicate frontmatter keys rejected', () => {
  for (const bad of ['github:../etc/repo', 'github:owner/repo/%2e%2e/x', 'github:owner/repo/a b', 'github:owner/repo?x=1', 'github:owner//sub', 'github:ow ner/repo']) {
    assert.throws(() => githubSkillUrl(bad), /github:user\/repo/, bad);
  }
  assert.equal(githubSkillUrl('github:owner/repo/skills/x'), 'https://raw.githubusercontent.com/owner/repo/HEAD/skills/x/SKILL.md');
  assert.throws(() => parseSkillMd('---\nname: first\nname: second\n---\n\nBody.', 'github:o/r'), /duplicate/i);
});

test('persistSkillSources refuses to clobber a malformed config but rebuilds a missing one', async (t) => {
  const root = await tmpWorkspace(t);
  const cfile = path.join(root, 'sci-agent.config.json');
  writeFileSync(cfile, '{broken json');
  assert.throws(() => persistSkillSources(cfile, ['github:o/r']), /Unexpected|JSON|malformed/i);
  assert.equal(readFileSync(cfile, 'utf8'), '{broken json');
  persistSkillSources(path.join(root, 'missing.json'), ['github:o/r']);
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'missing.json'), 'utf8')), { skills: { sources: ['github:o/r'] } });
  writeFileSync(cfile, JSON.stringify({ model: { provider: 'mock' }, skills: { sources: [] } }));
  persistSkillSources(cfile, ['github:o/r']);
  assert.deepEqual(JSON.parse(readFileSync(cfile, 'utf8')), { model: { provider: 'mock' }, skills: { sources: ['github:o/r'] } });
});

test('assertNotSymlink rejects symlinked session paths', async (t) => {
  const root = await tmpWorkspace(t);
  const target = path.join(root, 'real');
  await fs.mkdir(target);
  const link = path.join(root, 'link');
  try {
    await fs.symlink(target, link, 'dir');
  } catch {
    t.skip('symlink creation not permitted on this host');
    return;
  }
  assert.throws(() => assertNotSymlink(link), /symlink/i);
  assertNotSymlink(target);
  assertNotSymlink(path.join(root, 'does-not-exist'));
});

test('ACP clientInfo version matches the root package version', async () => {
  const rootVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  const A = methods.agent;
  const app = agent({ name: 'fixture' });
  let seenVersion = null;
  app.onRequest(A.initialize, ({ params: p }) => {
    seenVersion = p.clientInfo?.version;
    return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'fixture' }, agentCapabilities: {}, authMethods: [] };
  });
  app.onRequest(A.session.new, () => ({ sessionId: 's', configOptions: [] }));
  const session = new NativeAcpSession(app, { ask: async () => 'no', write: () => {} });
  try {
    await session.initialize('/tmp');
  } finally {
    session.close();
  }
  assert.equal(seenVersion, rootVersion);
});

test('vendored lesson-gate: malformed check events are clean errors, negative --limit is a usage error', async (t) => {
  const root = await tmpWorkspace(t);
  const store = path.join(root, 'store');
  await fs.mkdir(store);
  const events = [
    { v: 1, kind: 'lesson', id: 'lesson-1', scope: { kind: 'project', value: 'sci-agent' }, category: 'other', expected: 'e', actual: 'a', keywords: [] },
    { v: 1, kind: 'check', id: 'lesson-1', negative: 'false' },
  ];
  await fs.writeFile(path.join(store, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const verify = spawnSync(pyExe, ['-I', '-X', 'utf8', lessonGatePy, 'verify', '--store', store], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(verify.status, 0);
  assert.doesNotMatch(verify.stderr, /Traceback/);
  assert.match(verify.stderr, /error:/i);
  const preflight = spawnSync(pyExe, ['-I', '-X', 'utf8', lessonGatePy, 'preflight', '--store', store, '--limit', '-1'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(preflight.status, 2);
  assert.match(preflight.stderr, /limit/i);
}, noPython);

test('vendored lesson-gate split_command preserves unquoted Windows paths', () => {
  const snippet = [
    'import importlib.util, sys',
    `spec = importlib.util.spec_from_file_location("lg", ${JSON.stringify(lessonGatePy)})`,
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    'print("|".join(mod.split_command(r"C:\\Users\\me\\python.exe --fast")))',
  ].join('\n');
  const res = spawnSync(pyExe, ['-I', '-X', 'utf8', '-c', snippet], { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'C:/Users/me/python.exe|--fast');
}, noPython);
