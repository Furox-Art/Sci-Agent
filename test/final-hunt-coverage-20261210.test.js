import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, chmod, link, stat } from 'node:fs/promises';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../packages/core/src/config.js';
import { OpenAICompatProvider } from '../packages/core/src/provider.js';
import { fetchSkill } from '../packages/core/src/skills.js';
import { resolveExecutable } from '../packages/core/src/science/pybridge.js';
import { write_file } from '../packages/core/src/tools/fs-tools.js';
import { persistSkillSources, writeFileSafeSync } from '../packages/cli/src/repl.js';

async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sci-agent-cov-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('loadConfig rejects every wrong-typed section shape', async (t) => {
  const ws = await workspace(t);
  const cfgPath = path.join(ws, 'sci-agent.config.json');
  const put = (text) => writeFileSync(cfgPath, text);
  put('"just a string"');
  assert.throws(() => loadConfig(ws), /top level/);
  put('{"agent": {"workspaceRoot": "   "}}');
  assert.throws(() => loadConfig(ws), /workspaceRoot/);
  put('{"plugins": [123]}');
  assert.throws(() => loadConfig(ws), /plugins/);
  put('{"model": {"name": 5}}');
  assert.throws(() => loadConfig(ws), /model\.name/);
  put('{"model": {"temperature": "warm"}}');
  assert.throws(() => loadConfig(ws), /temperature/);
  put('{"agent": "nope"}');
  assert.throws(() => loadConfig(ws), /agent must be an object/);
  put('{"model": {"stream": "yes"}}');
  assert.throws(() => loadConfig(ws), /model\.stream/);
  put('{"agent": {"maxSteps": 0}}');
  assert.throws(() => loadConfig(ws), /agent\.maxSteps/);
  put('{"agent": {"sandbox": "off"}}');
  assert.throws(() => loadConfig(ws), /agent\.sandbox/);
  put('{"model": {"timeoutMs": 0}}');
  assert.throws(() => loadConfig(ws), /model\.timeoutMs/);
});

function fakeStreamProvider(lines) {
  const enc = new TextEncoder();
  let i = 0;
  return new OpenAICompatProvider({
    baseUrl: 'http://x/v1', model: 'm', stream: true,
    fetchImpl: async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (i < lines.length
            ? { value: enc.encode(lines[i++]), done: false }
            : { value: undefined, done: true }),
        }),
      },
    }),
  });
}

test('provider rejects non-array streamed tool_calls', async () => {
  const provider = fakeStreamProvider([
    'data: {"choices":[{"delta":{"tool_calls":123}}]}\n\n',
  ]);
  await assert.rejects(provider.chat({ messages: [] }), /tool_calls/);
});

test('provider caps streamed accumulation', async () => {
  const huge = 'x'.repeat(16_000_001);
  const provider = fakeStreamProvider([
    `data: {"choices":[{"delta":{"content":${JSON.stringify(huge)}}}]}\n\n`,
  ]);
  await assert.rejects(provider.chat({ messages: [] }), /size limit/);
});

const skillText = '---\nname: demo-skill\ndescription: d\n---\nBody text.\n';

test('fetchSkill rejects oversized declared bodies', async () => {
  await assert.rejects(
    fetchSkill('github:o/r', async () => ({
      ok: true,
      headers: { get: () => '3000000' },
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    })),
    /too large/,
  );
});

test('fetchSkill reads streamed bodies with a cap', async () => {
  const enc = new TextEncoder();
  const chunks = [enc.encode(skillText.slice(0, 10)), enc.encode(skillText.slice(10))];
  let i = 0;
  const parsed = await fetchSkill('github:o/r', async () => ({
    ok: true,
    headers: { get: () => null },
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { done: true }) }) },
  }));
  assert.equal(parsed.name, 'demo-skill');
  const big = enc.encode('y'.repeat(2_100_000));
  let j = 0;
  await assert.rejects(
    fetchSkill('github:o/r', async () => ({
      ok: true,
      headers: { get: () => null },
      body: { getReader: () => ({ read: async () => (j++ === 0 ? { value: big, done: false } : { done: true }) }) },
    })),
    /too large/,
  );
});

test('fetchSkill falls back to text() without a streaming body', async () => {
  const parsed = await fetchSkill('github:o/r', async () => ({
    ok: true,
    headers: { get: () => null },
    text: async () => skillText,
  }));
  assert.equal(parsed.name, 'demo-skill');
});

test('resolveExecutable handles absolute, PATH and cwd-exclusion cases', async (t) => {
  const ws = await workspace(t);
  const exe = path.join(ws, 'mytool');
  await writeFile(exe, '');
  assert.equal(resolveExecutable(exe), exe);
  assert.equal(resolveExecutable(path.join(ws, 'missing-abs')), null);
  assert.equal(resolveExecutable(''), null);
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = ws;
  assert.equal(resolveExecutable('mytool'), exe);
  assert.equal(resolveExecutable('no-such-tool-xyz'), null);
  // A same-named file in the cwd must not shadow the PATH entry.
  const cwdTool = path.join(process.cwd(), 'sci-agent-cwd-probe');
  await writeFile(cwdTool, '');
  try {
    await writeFile(path.join(ws, 'sci-agent-cwd-probe'), '');
    process.env.PATH = `.${path.delimiter}${ws}`;
    assert.equal(resolveExecutable('sci-agent-cwd-probe'), path.join(ws, 'sci-agent-cwd-probe'));
  } finally {
    unlinkSync(cwdTool);
  }
});

test('write_file failure at rename time cleans up and preserves the target', async (t) => {
  const ws = await workspace(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(ws, 'adir'));
  await assert.rejects(write_file.execute({ path: 'adir', content: 'x' }, { workspaceRoot: ws }));
  assert.ok((await stat(path.join(ws, 'adir'))).isDirectory());
  assert.deepEqual(await readdir(ws), ['adir']);
});

test('persistSkillSources refuses a hardlinked config target', async (t) => {
  const ws = await workspace(t);
  const victim = path.join(ws, 'victim.json');
  await writeFile(victim, '{"keep":true}');
  const cfgPath = path.join(ws, 'sci-agent.config.json');
  await link(victim, cfgPath);
  assert.throws(() => persistSkillSources(cfgPath, ['github:o/r']), /hardlinked/);
  assert.equal(await readFile(victim, 'utf8'), '{"keep":true}');
});

test('writeFileSafeSync failure leaves no temp file behind', async (t) => {
  if (process.platform === 'win32') { t.skip('chmod semantics differ on Windows'); return; }
  const ws = await workspace(t);
  await chmod(ws, 0o500);
  try {
    assert.throws(() => writeFileSafeSync(path.join(ws, 'out.json'), '{}'));
  } finally {
    await chmod(ws, 0o700);
  }
  assert.deepEqual(await readdir(ws), []);
});

test('sci-agent bridges settle on timeout even when the child ignores SIGTERM', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX signal semantics'); return; }
  const ws = await workspace(t);
  const fakePy = path.join(ws, 'fakepython');
  await writeFile(fakePy, "#!/bin/sh\ntrap '' TERM\nsleep 5\n", { mode: 0o755 });
  process.env.SCI_AGENT_PYTHON = fakePy;
  const { cds2_cli } = await import('../packages/core/src/science/sci-agent.js');
  const started = Date.now();
  const out = await cds2_cli.execute({ args: ['capabilities'], timeoutMs: 300 }, { workspaceRoot: ws });
  assert.ok(Date.now() - started < 4000, 'must settle via SIGKILL escalation');
  assert.match(out, /timeout/);
});
