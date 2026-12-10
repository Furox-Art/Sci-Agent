import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { edit_file, read_file, write_file } from '../packages/core/src/tools/fs-tools.js';
import { OpenAICompatProvider } from '../packages/core/src/provider.js';
import { loadConfig } from '../packages/core/src/config.js';
import { saveResearch, searchResearch, canonicalJSON } from '../packages/core/src/science/research-memory.js';
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';

async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sci-agent-hunt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('edit_file refuses invalid-UTF-8 files instead of corrupting bytes', async (t) => {
  const ws = await workspace(t);
  const file = path.join(ws, 'latin.txt');
  const original = Buffer.concat([Buffer.from('hello ', 'utf8'), Buffer.from([0xe9]), Buffer.from(' world\n', 'utf8')]);
  await writeFile(file, original);
  await assert.rejects(
    edit_file.execute({ path: 'latin.txt', oldText: 'hello', newText: 'hi' }, { workspaceRoot: ws }),
  );
  assert.deepEqual(await readFile(file), original);
});

test('read_file does not silently lossy-decode invalid UTF-8', async (t) => {
  const ws = await workspace(t);
  await writeFile(path.join(ws, 'latin.txt'), Buffer.from([0x61, 0xe9, 0x62, 0x0a]));
  const out = await read_file.execute({ path: 'latin.txt' }, { workspaceRoot: ws });
  assert.match(out, /invalid UTF-8/i);
});

test('write_file failure preserves the previous file contents', async (t) => {
  if (process.platform === 'win32') { t.skip('chmod semantics differ on Windows'); return; }
  const ws = await workspace(t);
  await write_file.execute({ path: 'keep.txt', content: 'ORIGINAL-CONTENT' }, { workspaceRoot: ws });
  await chmod(ws, 0o500);
  try {
    await assert.rejects(
      write_file.execute({ path: 'keep.txt', content: 'x'.repeat(5000) }, { workspaceRoot: ws }),
    );
  } finally {
    await chmod(ws, 0o700);
  }
  assert.equal(await readFile(path.join(ws, 'keep.txt'), 'utf8'), 'ORIGINAL-CONTENT');
  const entries = await readdir(ws);
  assert.deepEqual(entries, ['keep.txt']);
});

test('provider degrades deeply nested tool arguments instead of RangeError', async () => {
  const deep = '['.repeat(5000) + ']'.repeat(5000);
  const provider = new OpenAICompatProvider({
    baseUrl: 'http://x/v1', model: 'm', stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '', tool_calls: [{ id: '1', function: { name: 'f', arguments: deep } }] } }] }),
    }),
  });
  const res = await provider.chat({ messages: [] });
  assert.equal(res.toolCalls[0].arguments._raw, deep);
});

test('provider rejects non-array tool_calls with a clean error', async () => {
  const provider = new OpenAICompatProvider({
    baseUrl: 'http://x/v1', model: 'm', stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '', tool_calls: 123 } }] }),
    }),
  });
  await assert.rejects(provider.chat({ messages: [] }), /tool_calls/);
});

test('loadConfig reports wrong-typed sections with config context', async (t) => {
  const ws = await workspace(t);
  writeFileSync(path.join(ws, 'sci-agent.config.json'), '{"agent": null}');
  assert.throws(() => loadConfig(ws), /config/i);
  writeFileSync(path.join(ws, 'sci-agent.config.json'), '{"agent": {"workspaceRoot": 123}}');
  assert.throws(() => loadConfig(ws), /workspaceRoot/);
  writeFileSync(path.join(ws, 'sci-agent.config.json'), '{"plugins": "sci-tools"}');
  assert.throws(() => loadConfig(ws), /plugins/);
  writeFileSync(path.join(ws, 'sci-agent.config.json'), '{"model": null}');
  assert.throws(() => loadConfig(ws), /model/);
});

test('memory search skips one corrupt record and keeps the rest', async (t) => {
  const ws = await workspace(t);
  await saveResearch(ws, { evidence: [{ id: 'E1' }], hypotheses: [] }, { label: 'good' });
  const memDir = path.join(ws, '.sci-agent-research', 'memory');
  // Valid-hash record whose payload snapshot has the wrong shape.
  const badPayload = { schema: 1, label: 'bad', status: 'partial', snapshot: {} };
  const badId = createHash('sha256').update(canonicalJSON(badPayload)).digest('hex');
  writeFileSync(path.join(memDir, badId + '.json'), canonicalJSON({ id: badId, payload: badPayload }) + '\n');
  // Syntactically corrupt record file.
  writeFileSync(path.join(memDir, 'a'.repeat(64) + '.json'), '{not json');
  const results = await searchResearch(ws, 'good');
  assert.equal(results.length, 1);
  assert.equal(results[0].label, 'good');
});

test('runProcess timeout resolves even when the child ignores SIGTERM', async (t) => {
  if (process.platform === 'win32') { t.skip('Windows kill is unconditional'); return; }
  const { runProcess } = await import('../packages/core/src/science/sci-audit.js');
  const started = Date.now();
  const res = await runProcess(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);"], { timeout: 300 });
  assert.ok(Date.now() - started < 5000, 'timeout must resolve promptly');
  assert.equal(res.ok, false);
});
