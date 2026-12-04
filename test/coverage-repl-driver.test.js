// Line coverage for the awaited parts of packages/cli/src/repl.js: agent turns,
// /memory, /lesson, /save, /skills, connect-mode sessions, the busy gate, the
// close-wait path, approval prompts and sub-agent events. Every scenario runs in
// a child driver that imports startRepl directly with a fake TTY: piped stdin
// would drop lines that arrive while a command is busy, so the driver writes the
// next scripted line only after the REPL prints its prompt. Child-process
// coverage is merged into the parent report by the test runner.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePython } from '../packages/core/src/science/pybridge.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'sciagent-cov-repl-driver-'));
after(() => rmSync(root, { recursive: true, force: true }));

const replUrl = new URL('../packages/cli/src/repl.js', import.meta.url).href;
const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').replace(/^sci> /gm, '');

// eq-layer console script on PATH: makes buildSteering succeed through the 'cli'
// transport so the steering branch in handle() is exercised without any Python
// package installation.
const eqBin = path.join(root, 'eq-bin');
mkdirSync(eqBin);
writeFileSync(
  path.join(eqBin, 'eq-layer'),
  `#!${process.execPath}\nlet raw='';process.stdin.on('data',(d)=>raw+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({system_instruction:'Steer with SI units.',policy:{name:'careful',register:'formal'}})+'\\n');});\n`,
);
chmodSync(path.join(eqBin, 'eq-layer'), 0o755);

// A Windows host that has the eq-layer Python package installed satisfies
// buildSteering through the 'portable' transport, so the console-script path
// under test is never reached. This stand-in interpreter keeps the CI shape
// (no eq-layer package) by failing the `-c` probe while still delegating every
// script invocation — the vendored lesson-gate CLI — to the real interpreter.
const hostPython = process.platform === 'win32' ? resolvePython() : null;
const pythonShim = path.join(root, 'py-shim');
if (hostPython && path.isAbsolute(hostPython)) {
  mkdirSync(pythonShim);
  writeFileSync(
    path.join(pythonShim, 'python'),
    `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nif (process.argv.includes('-c')) process.exit(1);\nconst r = spawnSync(${JSON.stringify(hostPython)}, process.argv.slice(2), { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`,
  );
  chmodSync(path.join(pythonShim, 'python'), 0o755);
}

let serial = 0;
function workspace(cfg, sessions = null) {
  const d = path.join(root, 'ws' + serial++);
  mkdirSync(d);
  writeFileSync(path.join(d, 'sci-agent.config.json'), JSON.stringify(cfg));
  if (sessions) {
    mkdirSync(path.join(d, '.sci-agent-sessions'));
    for (const [file, body] of Object.entries(sessions)) writeFileSync(path.join(d, '.sci-agent-sessions', file), body);
  }
  return d;
}
const mockCfg = (extra = {}) => ({ model: { provider: 'mock' }, skills: { sources: [] }, ...extra });

const driver = path.join(root, 'driver.mjs');
writeFileSync(
  driver,
  String.raw`
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

const mode = process.argv[2];
const ws = process.env.WS;
const replUrl = process.env.REPL_URL;
const realExit = process.exit.bind(process);
let exitCode = null;
process.exit = (code = 0) => { if (exitCode === null) exitCode = Number(code); };

const { PassThrough } = await import('node:stream');
const stdin = new PassThrough();
Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
Object.defineProperty(stdin, 'isTTY', { value: true, configurable: true });
if (process.env.EQ_BIN) process.env.PATH = process.env.EQ_BIN + nodePath.delimiter + process.env.PATH;

const cfgPath = ws + '/sci-agent.config.json';
if (mode === 'skills') {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('del/conf')) { try { fs.unlinkSync(cfgPath); } catch {} }
    if (u.includes('ok/skill') || u.includes('new/skill') || u.includes('del/conf')) {
      return { ok: true, status: 200, text: async () => '---\nname: demo-skill\ndescription: A deterministic demo skill\n---\nSkill body' };
    }
    return { ok: false, status: 404, text: async () => 'missing' };
  };
}

const response = (content, toolCalls = [], streamed = false, reasoning = null) => ({ content, toolCalls, reasoning, streamed });
function connWith(script) {
  return {
    kind: 'chatgpt-plan',
    model: 'conn-model',
    label: 'Connected via plan',
    email: 'tester@example.com',
    usageUrl: 'https://example.com/usage',
    provider: {
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'conn-model',
      async chat(opts) {
        const step = script.shift();
        if (!step) return response('(provider idle)');
        return step(opts);
      },
    },
  };
}

// Prompt-driven line pump: each 'sci> ' prompt releases exactly one scripted line.
// A settle lock keeps a second line from being written before the command that
// consumed the previous line has started (it would hit the busy gate instead).
const queue = [];
let lock = false;
let pendingPrompt = false;
const extras = [];
const origWrite = process.stdout.write.bind(process.stdout);
function maybeWrite() {
  if (lock || !queue.length) return;
  lock = true;
  const next = queue.shift();
  setTimeout(() => {
    stdin.write(next + '\n');
    setTimeout(() => {
      lock = false;
      if (pendingPrompt) { pendingPrompt = false; maybeWrite(); }
    }, 40);
  }, 20);
}
function pump(anchor, line) { extras.push({ anchor, line, fed: false }); }
process.stdout.write = (chunk, ...rest) => {
  const r = origWrite(chunk, ...rest);
  const s = String(chunk);
  if (s.indexOf('sci> ') !== -1) {
    if (lock) pendingPrompt = true;
    else maybeWrite();
  }
  for (const p of extras) if (!p.fed && s.indexOf(p.anchor) !== -1) { p.fed = true; setTimeout(() => stdin.write(p.line + '\n'), 20); }
  return r;
};
function waitExit() {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (exitCode !== null) return resolve();
      if (Date.now() - t0 > 25000) return reject(new Error('repl did not exit'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

const INTERACTIVE = {
  surface: ['', 'hello', '/research', '/memory save mylabel', '/memory search mylabel', '/memory', '/memory bogus', '/lesson', '/lesson preflight', '/lesson export', '/lesson bogus', '/save', '/clear', '/sessions', '/exit'],
  get: ['/memory get ' + process.env.GETID, '/memory get bad', '/exit'],
  skills: ['/skills', '/skills add', '/skills add github:new/skill', '/skills add github:del/conf', '/skills add notaskill:x/y', '/exit'],
  steplimit: ['go', '/exit'],
  warning: ['claim', '/memory save relabel', '/exit'],
  task: ['go', '/exit'],
  taskerr: ['go', '/exit'],
  sandbox: ['hello', '/sandbox', '/exit'],
  approval: ['hello', '/exit'],
};

const f1 = ({ onChunk }) => {
  onChunk({ type: 'reasoning_delta', text: 'pondering ' });
  onChunk({ type: 'info', text: 'provider hint: deterministic fixture' });
  return response('', [{ id: 'c1', name: 'list_dir', arguments: { path: '.' } }], false, 'Plan: list the workspace');
};
const f2 = ({ onChunk }) => {
  const parts = ['## Results\n', 'See **bold** and \x60code\x60 at https://example.com/x\n', '\x60\x60\x60js\n', 'run()\n', '\x60\x60\x60\n'];
  for (const p of parts) onChunk({ type: 'text_delta', text: p });
  return { content: parts.join(''), toolCalls: [], reasoning: null, streamed: true };
};
const f3 = () => response('', [{ id: 'c2', name: 'read_file', arguments: { path: 'missing.txt' } }], false);
const f4 = () => response('Final \x60answer\x60 line\n\x60\x60\x60py\nrun()\n\x60\x60\x60\nEnd of report', [], false);
const f5 = () => response('ok', [], false);
const timeoutErr = () => { const e = new Error('request timed out'); e.name = 'TimeoutError'; return e; };

try {
  if (mode === 'oneshot') {
    const { startRepl } = await import(replUrl);
    await startRepl(['--workspace', ws, '--prompt', 'hello there']);
    stdin.end();
  } else if (mode === 'events') {
    queue.push('/help', '', 'first', 'second', '/test', '/sessions', '/model', '/research', '/save', '/clear', '/exit');
    const { startRepl } = await import(replUrl);
    await startRepl(['--workspace', ws], { connection: connWith([f1, f2, f3, f4, f5]) });
  } else if (mode === 'busy') {
    const connection = connWith([async () => { await new Promise((r) => setTimeout(r, 500)); return response('slow answer'); }]);
    const { startRepl } = await import(replUrl);
    const p = startRepl(['--workspace', ws], { connection });
    setTimeout(() => stdin.write('hello\n'), 120);
    setTimeout(() => stdin.write('\n'), 200);
    setTimeout(() => stdin.write('again\n'), 280);
    setTimeout(() => stdin.write('more\n'), 340);
    setTimeout(() => stdin.end(), 420);
    await p;
  } else if (mode === 'timeout') {
    queue.push('/test', 'hello', '/exit');
    const { startRepl } = await import(replUrl);
    await startRepl(['--workspace', ws], { connection: connWith([() => { throw timeoutErr(); }, () => { throw timeoutErr(); }]) });
  } else {
    const lines = INTERACTIVE[mode];
    if (!lines) throw new Error('unknown mode ' + mode);
    queue.push(...lines);
    if (mode === 'approval') pump('[Approve]', 'y');
    const argv = ['--workspace', ws];
    if (mode === 'sandbox') argv.push('--sandbox');
    const { startRepl } = await import(replUrl);
    await startRepl(argv);
    await waitExit();
  }
  console.log('DRIVER_OK EXITCODE=' + String(exitCode));
  realExit(0);
} catch (e) {
  console.log('DRIVER_ERR ' + String(e && e.message));
  realExit(1);
}
`,
);

const execFileP = promisify(execFile);
// Windows cannot run the `#!` eq-layer fixture and cannot be given a `.cmd`
// shim, so the child driver preloads test/support/win-fixture-exec.mjs.
const win32 = process.platform === 'win32';
const winPreload = win32 ? ['--import', new URL('./support/win-fixture-exec.mjs', import.meta.url).href] : [];
// The scenarios assert the PATH console-script ('cli') transport. A Python
// interpreter that happens to have eq-layer installed would win the 'portable'
// race, so the interpreter discovery variables are scrubbed.
const PYTHON_ENV = /^(sci_agent_python|localappdata|programfiles|programw6432)$/;
async function run(mode, ws, env = {}) {
  const childEnv = { ...process.env, WS: ws, REPL_URL: replUrl, EQ_BIN: eqBin, SCI_AGENT_FIXTURE_ROOT: root };
  for (const key of Object.keys(childEnv)) if (PYTHON_ENV.test(key.toLowerCase())) delete childEnv[key];
  if (hostPython && path.isAbsolute(hostPython)) childEnv.SCI_AGENT_PYTHON = path.join(pythonShim, 'python');
  let stdout;
  try {
    ({ stdout } = await execFileP(process.execPath, [...winPreload, driver, mode], {
      env: { ...childEnv, ...env },
      encoding: 'utf8',
      timeout: 120000,
    }));
  } catch (e) {
    throw new Error(`driver ${mode} failed: ${String(e.stdout ?? e.message).slice(-4000)}`);
  }
  return strip(stdout);
}

test('turn, research snapshot, memory, lessons and /save run in sequence with eq-layer steering', async () => {
  const ws = workspace(mockCfg({ agent: { maxSteps: 5 } }), {
    'alpha.json': JSON.stringify({ id: 'alpha', title: 'Alpha', updatedAt: '2026-02-01T10:00:00.000Z', messages: [{ role: 'system', content: 'sys-alpha' }, { role: 'user', content: 'old question' }] }),
  });
  const out = await run('surface', ws);
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^Previous session loaded \(1 messages\) — \/clear to reset\.$/m);
  // eq-layer steering was applied before the turn instead of silently skipping it.
  assert.match(out, /^eq-layer: steering applied \(cli\)$/m);
  assert.match(out, /\(Mock provider\) Listed the workspace/);
  assert.match(out, /"evidence": \[/);
  assert.match(out, /"label": "mylabel"/);
  assert.match(out, /"status": "completed"/);
  assert.match(out, /"score": 1/);
  assert.match(out, /^Error: Usage: \/memory save \[label\] \| search \[query\] \| get <id>$/m);
  assert.match(out, /"lessons":0/);
  assert.match(out, /^## lesson-gate rules$/m);
  assert.match(out, /^No lessons exported\.$/m);
  assert.match(out, /^Error: Usage: \/lesson stats \| preflight \| export$/m);
  const saved = out.match(/^Saved: (.+)$/m)?.[1];
  assert.ok(saved, 'save path printed');
  const md = readFileSync(saved, 'utf8');
  assert.match(md, /^# Sci-Agent Chat$/m);
  assert.match(md, /^## User$/m);
  assert.match(md, /\*\*→ tool:\*\* list_dir/);
  assert.match(md, /^> result: /m);
  assert.match(md, /\*\*Sci-Agent\*\*/);
  assert.match(out, /^Chat cleared \(history file was also reset\)\.$/m);
  assert.match(out, /^  1\. Alpha 0 messages · .* ← current$/m);
  assert.match(out, /^Bye\.$/m);
  const stored = JSON.parse(readFileSync(path.join(ws, '.sci-agent-sessions', 'alpha.json'), 'utf8'));
  assert.equal(stored.title, 'Alpha');
  assert.equal(stored.messages.length, 1);

  // Phase 2: /memory get with the content-derived record id written in phase 1.
  const memDir = path.join(ws, '.sci-agent-research', 'memory');
  const record = (await fs.readdir(memDir)).find((f) => /^[a-f0-9]{64}\.json$/.test(f));
  assert.ok(record, 'memory record written');
  const id = record.slice(0, -5);
  const got = await run('get', ws, { GETID: id });
  assert.match(got, /DRIVER_OK/);
  assert.match(got, new RegExp(`"id": "${id}"`));
  assert.match(got, /"label": "mylabel"/);
  assert.match(got, /^Error: Invalid memory ID$/m);
});

test('/skills lists remote sources, reports failures and persists /skills add (patched fetch, no network)', async () => {
  const ws = workspace({ model: { provider: 'mock' }, skills: { sources: ['github:ok/skill', 'github:bad/skill'] } });
  const out = await run('skills', ws);
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^Loading skills…$/m);
  assert.match(out, /^demo-skill \(github:ok\/skill\)$/m);
  assert.match(out, /^  A deterministic demo skill$/m);
  assert.match(out, /^✕ github:bad\/skill: Could not fetch SKILL\.md \(404\): https:\/\/raw\.githubusercontent\.com\/bad\/skill\/HEAD\/SKILL\.md$/m);
  assert.match(out, /^Usage: \/skills add github:user\/repo\[\/sub\/path\]$/m);
  assert.match(out, /^Adding skill github:new\/skill…$/m);
  assert.match(out, /^✓ Skill added: demo-skill \(github:new\/skill\)$/m);
  // The del/conf add ran after the fetch shim deleted the config file: the
  // catch path rebuilt the config from scratch, so the model block is gone.
  assert.match(out, /^✓ Skill added: demo-skill \(github:del\/conf\)$/m);
  assert.match(out, /^✕ notaskill:x\/y: Invalid skill source: notaskill:x\/y .+"github:user\/repo" expected\)$/m);
  assert.match(out, /^Bye\.$/m);
  const persisted = JSON.parse(readFileSync(path.join(ws, 'sci-agent.config.json'), 'utf8'));
  assert.deepEqual(persisted.skills.sources, ['github:ok/skill', 'github:bad/skill', 'github:new/skill', 'github:del/conf']);
  assert.equal(persisted.model, undefined);
});

test('connected mode renders reasoning, info, streamed markdown, tool calls and command output', async () => {
  const ws = workspace(mockCfg());
  const out = await run('events', ws);
  assert.match(out, /DRIVER_OK EXITCODE=null/);
  // connection banner
  assert.match(out, /Connected via plan tester@example\.com \| Account usage: https:\/\/example\.com\/usage/);
  // reasoning delta, info, full reasoning and tool call/result from step one
  assert.match(out, /pondering /);
  assert.match(out, /^provider hint: deterministic fixture$/m);
  assert.match(out, /^🧠 Plan: list the workspace$/m);
  assert.match(out, /^→ list_dir \{"path":"\."\}$/m);
  assert.match(out, /^← sci-agent\.config\.json \(\d+ bytes\)$/m);
  // streamed text through the line styler: heading, link, bold, inline code and fences
  assert.match(out, /^## Results$/m);
  assert.match(out, /See bold and code at https:\/\/example\.com\/x/);
  assert.match(out, /^── js ──$/m);
  assert.match(out, /^run\(\)$/m);
  assert.match(out, /^── code ──$/m);
  // non-streamed text goes through mdTerm (fences and inline code)
  assert.match(out, /^── py ──────────$/m);
  assert.match(out, /End of report/);
  // failing tool result is rendered in the red branch
  assert.match(out, /^→ read_file \{"path":"missing\.txt"\}$/m);
  assert.match(out, /^← Error: ENOENT: no such file or directory, lstat '.*missing\.txt'$/m);
  // steering applied once per turn
  assert.equal([...out.matchAll(/eq-layer: steering applied \(cli\)/g)].length, 2);
  // /test, connect-mode /sessions, /model, /research, /save, /clear
  assert.match(out, /^✓ connection ok \(\d+ ms\) — sample response: ok$/m);
  assert.match(out, /^Connected-provider mode uses separate ephemeral chat history\. Exit to change accounts\.$/m);
  assert.match(out, /"provider": "chatgpt-plan"/);
  assert.match(out, /"baseUrl": "http:\/\/127\.0\.0\.1:9\/v1"/);
  assert.match(out, /"evidence": \[/);
  const saved = out.match(/^Saved: (.+)$/m)?.[1];
  assert.ok(saved, 'save path printed');
  const md = readFileSync(saved, 'utf8');
  assert.match(md, /\*\*→ tool:\*\* list_dir/);
  assert.match(md, /\*\*→ tool:\*\* read_file/);
  assert.match(out, /^Chat cleared \(history file was also reset\)\.$/m);
  assert.match(out, /^Bye\.$/m);
});

test('input arriving while a task runs is rejected and /exit close waits for the task', async () => {
  const ws = workspace(mockCfg());
  const out = await run('busy', ws);
  assert.match(out, /DRIVER_OK EXITCODE=null/);
  assert.equal([...out.matchAll(/^\(previous task running; please wait\)$/gm)].length, 2);
  assert.match(out, /^slow answer$/m);
  assert.match(out, /^Bye\.$/m);
});

test('/test and a free-text turn report the provider TimeoutError distinctly', async () => {
  const ws = workspace(mockCfg());
  const out = await run('timeout', ws);
  assert.match(out, /DRIVER_OK EXITCODE=null/);
  assert.match(out, /^✕ failed \(\d+ ms\): timed out after 15 s — the model server did not answer$/m);
  assert.match(out, /^Error: request timed out$/m);
  assert.match(out, /^Bye\.$/m);
});

test('--sandbox enables the local process sandbox at startup and is reported by /sandbox', async () => {
  const ws = workspace(mockCfg());
  const out = await run('sandbox', ws, { SCI_AGENT_MOCK: JSON.stringify(['sandbox turn ok']) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^Local process sandbox enabled: Bubblewrap \| read-only project \| isolated network$/m);
  assert.match(out, /^sandbox turn ok$/m);
  assert.match(out, /"enabled": true/);
  assert.match(out, /"backend": "bubblewrap"/);
  assert.match(out, /^Bye\.$/m);
  // steering is skipped entirely in sandbox mode
  assert.doesNotMatch(out, /eq-layer: steering applied/);
});

test('a write_file tool call asks for approval through the serial queue and honours "y"', async () => {
  const ws = workspace(mockCfg());
  const script = [{ toolCalls: [{ name: 'write_file', arguments: { path: 'out.txt', content: 'payload' } }] }, { content: 'file written' }];
  const out = await run('approval', ws, { SCI_AGENT_MOCK: JSON.stringify(script) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /\[Approve\] write_file \{"path":"out\.txt","content":"payload"\} \(y\/n\) /);
  assert.match(out, /^file written$/m);
  assert.equal(readFileSync(path.join(ws, 'out.txt'), 'utf8'), 'payload');
  assert.match(out, /^Bye\.$/m);
});

test('the step limit emits an error event and ends the turn as partial', async () => {
  const ws = workspace(mockCfg({ agent: { maxSteps: 1 } }));
  const script = [{ toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }] }];
  const out = await run('steplimit', ws, { SCI_AGENT_MOCK: JSON.stringify(script) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^Error: Step limit exceeded \(1\); loop stopped\.$/m);
  assert.match(out, /^— step 1\/1 —$/m);
  assert.match(out, /^Bye\.$/m);
});

test('an ungrounded answer emits the warning event and is stored as withheld', async () => {
  const ws = workspace(mockCfg({ agent: { maxSteps: 1 } }));
  const out = await run('warning', ws, { SCI_AGENT_MOCK: JSON.stringify([{ content: 'deterministic value = 5' }]) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^⚠ Answer marked unverified: still unsupported after the grounding check/m);
  assert.match(out, /"status": "withheld"/);
  assert.match(out, /^Bye\.$/m);
});

test('the task tool streams sub-agent start, tool, summary and end events', async () => {
  const ws = workspace(mockCfg());
  const script = [
    { toolCalls: [{ name: 'task', arguments: { prompt: 'Investigate the workspace' } }] },
    { toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }] },
    { content: 'Child summary.' },
    { content: 'Parent done.' },
  ];
  const out = await run('task', ws, { SCI_AGENT_MOCK: JSON.stringify(script) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^▶ Sub-agent started: Investigate the workspace$/m);
  assert.match(out, /^  ↳ Investigate the workspace · tool → list_dir$/m);
  assert.match(out, /^  ↳ Investigate the workspace · tool_result$/m);
  assert.match(out, /^  ↳ Investigate the workspace · Child summary\.$/m);
  assert.match(out, /^  ↳ Investigate the workspace · step$/m);
  assert.match(out, /^■ Sub-agent finished: Investigate the workspace$/m);
  assert.match(out, /Sub-agent finished \(\d+ steps\)/);
  assert.match(out, /^Parent done\.$/m);
  assert.match(out, /^Bye\.$/m);
});

test('a sub-agent that stops after malformed calls is surfaced as an error sub-event and failed result', async () => {
  const ws = workspace(mockCfg());
  const script = [
    { toolCalls: [{ name: 'task', arguments: { prompt: 'Failing child' } }] },
    { toolCalls: [{ name: 'bogus_tool', arguments: {} }] },
    { toolCalls: [{ name: 'bogus_tool', arguments: {} }] },
    { toolCalls: [{ name: 'bogus_tool', arguments: {} }] },
    { content: 'Recovered.' },
  ];
  const out = await run('taskerr', ws, { SCI_AGENT_MOCK: JSON.stringify(script) });
  assert.match(out, /DRIVER_OK EXITCODE=0/);
  assert.match(out, /^  ↳ Failing child · error: Stopped after 3 consecutive malformed tool calls\.$/m);
  assert.match(out, /^← Error: Researcher did not finish with a grounded result$/m);
  assert.match(out, /^Recovered\.$/m);
  assert.match(out, /^Bye\.$/m);
});

test('--prompt one-shot turns resolve through the closed promise instead of terminating early', async () => {
  const ws = workspace(mockCfg());
  const out = await run('oneshot', ws, { SCI_AGENT_MOCK: JSON.stringify(['one-shot answer']) });
  assert.match(out, /DRIVER_OK EXITCODE=null/);
  assert.match(out, /one-shot answer/);
  assert.doesNotMatch(out, /^Bye\.$/m);
  const stored = JSON.parse(readFileSync(path.join(ws, '.sci-agent-sessions', 'default.json'), 'utf8'));
  assert.ok(stored.messages.some((m) => m.role === 'user' && m.content === 'hello there'));
});
