// Line coverage for packages/cli/src/repl.js command surface that is fully
// synchronous (session management, listings, inspection commands) plus single
// awaited commands run as the last line of a piped session. Scenarios that need
// several awaited commands in sequence live in coverage-repl-driver.test.js,
// because a piped line is dropped by the REPL's busy gate while a task runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(repo, 'packages', 'cli', 'bin', 'sci-agent.js');
const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').replace(/^sci> /gm, '');
const cfgFile = (root) => path.join(root, 'sci-agent.config.json');
const writeCfg = (root, cfg) => fs.writeFile(cfgFile(root), JSON.stringify(cfg));
const mockCfg = (extra = {}) => ({ model: { provider: 'mock' }, skills: { sources: [] }, ...extra });

async function tmpRoot(t, prefix) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  return d;
}
function runRepl(root, input, env = {}) {
  const r = spawnSync(process.execPath, [bin, '--workspace', root], {
    input,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: strip(r.stdout), err: strip(r.stderr) };
}

test('synchronous command surface: help, model, research, tools, plugins and session management', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-sync-');
  await writeCfg(root, mockCfg({ agent: { maxSteps: 5 } }));
  const sessDir = path.join(root, '.sci-agent-sessions');
  await fs.mkdir(sessDir);
  await fs.writeFile(
    path.join(sessDir, 'alpha.json'),
    JSON.stringify({ id: 'alpha', title: 'Alpha', updatedAt: '2026-02-01T10:00:00.000Z', messages: [{ role: 'system', content: 'sys-alpha' }, { role: 'user', content: 'old question' }] }),
  );
  // A corrupt session file must be skipped by both the startup loader and the listing.
  await fs.writeFile(path.join(sessDir, 'broken.json'), '{ not json');

  const input = [
    '', // blank line
    '/help',
    '/model',
    '/research',
    '/tools zzzznope',
    '/tools write file',
    '/plugins',
    '/sessions',
    '/sessions ren 1 Renamed',
    '/sessions ren 1',
    '/sessions ren 9 Missing',
    '/sessions 9',
    '/sessions del 9',
    '/sessions 1',
    '/clear',
    '/sessions',
    '/sessions del 1',
    '/sessions',
    '/exit',
    '',
  ].join('\n');
  const { status, out } = runRepl(root, input);
  assert.equal(status, 0);
  assert.match(out, /^Previous session loaded \(1 messages\) — \/clear to reset\.$/m);
  assert.match(out, /^Commands:$/m);
  assert.match(out, /"provider": "mock"/);
  assert.match(out, /"apiKey": ""/);
  assert.match(out, /^No research state for the latest run\.$/m);
  assert.match(out, /^No tools match "zzzznope"\.$/m);
  assert.match(out, /^  write_file \(requires approval\) — /m);
  assert.match(out, /^Total: \d+ plugins, \d+ tools$/m);
  assert.match(out, /^Sessions — \/sessions <no> \(switch\) · \/sessions del <no> \(delete\) · \/sessions ren <no> <title>$/m);
  assert.match(out, /^  1\. Alpha 1 messages · 2026-02-01 10:00 ← current$/m);
  assert.match(out, /^Renamed: Renamed$/m);
  assert.match(out, /^Usage: \/sessions ren <no> <new title>$/m);
  assert.match(out, /^Invalid session number\.$/m);
  assert.match(out, /^Switched to session: Renamed \(1 messages\)$/m);
  assert.match(out, /^Chat cleared \(history file was also reset\)\.$/m);
  assert.match(out, /^  1\. Renamed 0 messages · .* ← current$/m);
  assert.match(out, /^Session deleted: Renamed \(it was the current session; started fresh\)$/m);
  assert.match(out, /^No saved sessions\.$/m);
  assert.match(out, /^Bye\.$/m);
  // The renamed session was rewritten by the switch/clear cycle before deletion.
  const stored = JSON.parse(await fs.readFile(path.join(sessDir, 'alpha.json'), 'utf8').catch(() => 'null'));
  assert.equal(stored, null, 'the deleted session file is gone');
});

test('/test reports success, a generic failure and the 15 s timeout branch', async (t) => {
  const okRoot = await tmpRoot(t, 'sciagent-cov-repl-testok-');
  await writeCfg(okRoot, mockCfg());
  const ok = runRepl(okRoot, '/test\n/exit\n', { SCI_AGENT_MOCK: JSON.stringify(['ok']) });
  assert.equal(ok.status, 0, ok.err);
  assert.match(ok.out, /^Testing model connection…$/m);
  assert.match(ok.out, /^✓ connection ok \(\d+ ms\) — sample response: ok$/m);

  const failRoot = await tmpRoot(t, 'sciagent-cov-repl-testfail-');
  await writeCfg(failRoot, { model: { provider: 'openai-compat', baseUrl: 'http://127.0.0.1:1', name: 'unused' }, skills: { sources: [] } });
  const fail = runRepl(failRoot, '/test\n/exit\n');
  assert.equal(fail.status, 0, fail.err);
  assert.match(fail.out, /^✕ failed \(\d+ ms\): .+$/m);
  assert.doesNotMatch(fail.out, /timed out after 15 s/);

  // A provider aborting with a TimeoutError hits the dedicated timeout message.
  const toRoot = await tmpRoot(t, 'sciagent-cov-repl-testto-');
  await writeCfg(toRoot, { model: { provider: 'openai-compat', baseUrl: 'http://example.invalid/v1', name: 'unused' }, skills: { sources: [] } });
  const shim = path.join(toRoot, 'timeout-shim.cjs');
  await fs.writeFile(shim, `globalThis.fetch = async () => { const e = new Error('request timed out'); e.name = 'TimeoutError'; throw e; };\n`);
  const to = runRepl(toRoot, '/test\n', { NODE_OPTIONS: `--require ${shim}` });
  assert.equal(to.status, 0, to.err);
  assert.match(to.out, /^✕ failed \(\d+ ms\): timed out after 15 s — the model server did not answer$/m);
  assert.match(to.out, /^Bye\.$/m);
});

test('a provider failure during a free-text turn is reported by the handle() catch', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-turnfail-');
  await writeCfg(root, { model: { provider: 'openai-compat', baseUrl: 'http://example.invalid/v1', name: 'unused' }, skills: { sources: [] } });
  const shim = path.join(root, 'timeout-shim.cjs');
  await fs.writeFile(shim, `globalThis.fetch = async () => { const e = new Error('request timed out'); e.name = 'TimeoutError'; throw e; };\n`);
  const { status, out } = runRepl(root, 'hello\n', { NODE_OPTIONS: `--require ${shim}` });
  assert.equal(status, 0);
  assert.match(out, /^Error: request timed out$/m);
  assert.match(out, /^Bye\.$/m);
});

test('an unreadable sessions directory is reported as empty and never breaks the REPL', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-sessdir-');
  await writeCfg(root, mockCfg());
  // A regular file where the sessions directory should be makes readdir throw.
  await fs.writeFile(path.join(root, '.sci-agent-sessions'), 'not a directory');
  const { status, out } = runRepl(root, '/sessions\n/clear\nhello\n', { SCI_AGENT_MOCK: JSON.stringify(['still alive']) });
  assert.equal(status, 0);
  assert.match(out, /^No saved sessions\.$/m);
  assert.match(out, /^Chat cleared locally, but the history file could NOT be reset — see warning above\.$/m);
  assert.match(out, /still alive/);
  assert.match(out, /^Bye\.$/m);
});

test('a loaded session without a leading system message gets one prepended when skills load', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-nosys-');
  await writeCfg(root, mockCfg({ skills: { sources: ['github:ok/skill'] } }));
  const sessDir = path.join(root, '.sci-agent-sessions');
  await fs.mkdir(sessDir);
  await fs.writeFile(path.join(sessDir, 'default.json'), JSON.stringify({
    id: 'default', title: 'default', updatedAt: '2026-02-01T10:00:00.000Z',
    messages: [{ role: 'user', content: 'earlier question' }],
  }));
  const shim = path.join(root, 'skill-shim.cjs');
  await fs.writeFile(shim, `globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '---\\nname: demo-skill\\ndescription: demo skill\\n---\\ndemo body\\n' });\n`);
  const { status, out } = runRepl(root, '/exit\n', { NODE_OPTIONS: `--require ${shim}` });
  assert.equal(status, 0);
  assert.match(out, /Previous session loaded \(0 messages\)/);
  assert.match(out, /^Bye\.$/m);
});

test('session ranking falls back to a full parse when updatedAt is beyond the head sniff', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-head-');
  await writeCfg(root, mockCfg());
  const sessDir = path.join(root, '.sci-agent-sessions');
  await fs.mkdir(sessDir);
  await fs.writeFile(path.join(sessDir, 'older.json'), JSON.stringify({
    id: 'older', title: 'older', updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [
      { role: 'user', content: 'older one' },
      { role: 'assistant', content: 'older two' },
    ],
  }));
  const big = 'x'.repeat(5000);
  await fs.writeFile(
    path.join(sessDir, 'newer.json'),
    `{"id":"newer","title":"newer","messages":[{"role":"user","content":"${big}"}],"updatedAt":"2099-01-01T00:00:00.000Z"}`,
  );
  const { status, out } = runRepl(root, '/exit\n', {});
  assert.equal(status, 0);
  assert.match(out, /Previous session loaded \(0 messages\)/);
});

test('a corrupt newest session file falls through to the next candidate', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-corrupt-');
  await writeCfg(root, mockCfg());
  const sessDir = path.join(root, '.sci-agent-sessions');
  await fs.mkdir(sessDir);
  await fs.writeFile(
    path.join(sessDir, 'broken.json'),
    '{"id":"broken","title":"broken","updatedAt":"2099-01-01T00:00:00.000Z","message_count":1,"messages":[{"role":"user","content":"truncated"',
  );
  await fs.writeFile(path.join(sessDir, 'older.json'), JSON.stringify({
    id: 'older', title: 'older', updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [
      { role: 'user', content: 'older one' },
      { role: 'assistant', content: 'older two' },
      { role: 'user', content: 'older three' },
    ],
  }));
  const { status, out } = runRepl(root, '/exit\n', {});
  assert.equal(status, 0);
  assert.match(out, /Previous session loaded \(2 messages\)/);
});

test('--prompt runs a single turn and exits without entering the interactive loop', async (t) => {
  const root = await tmpRoot(t, 'sciagent-cov-repl-prompt-');
  await writeCfg(root, mockCfg());
  const r = spawnSync(process.execPath, [bin, '--workspace', root, '--prompt', 'summarize the workspace'], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, SCI_AGENT_MOCK: JSON.stringify(['one-shot reply']) },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = strip(r.stdout);
  assert.match(out, /Sci-Agent v\d/);
  assert.match(out, /one-shot reply/);
  assert.doesNotMatch(out, /^Bye\.$/m);
  const stored = JSON.parse(await fs.readFile(path.join(root, '.sci-agent-sessions', 'default.json'), 'utf8'));
  assert.ok(stored.messages.some((m) => m.role === 'user' && m.content === 'summarize the workspace'));
});
