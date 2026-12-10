// Coverage for the local-runtime and native-agent CLIs. Every scenario runs in
// a child process: the interactive terminal is simulated with a fake TTY plus a
// prompt-driven answer pump, and external executables (ollama/claude/agy) are
// tiny fixture scripts on PATH. Child-process coverage is merged by the runner.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(os.tmpdir(), 'sciagent-cli-ln-'));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });

const localUrl = new URL('../packages/cli/src/local-cli.js', import.meta.url).href;
const nativeUrl = new URL('../packages/cli/src/native-agent-cli.js', import.meta.url).href;
const sdkUrl = new URL('../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js', import.meta.url).href;

// OpenAI-compatible local server for the non-start scenarios.
const models = [{ id: 'm-one' }, { id: 'm-two' }];
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/models') { res.end(JSON.stringify({ data: models })); return; }
  if (req.url === '/api/tags') {
    res.end(JSON.stringify({ models: [{ model: 'tiny:latest', size: 123456789, details: { parameter_size: '1B', quantization_level: 'Q4_K_M' } }] }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
// An open listen handle suppresses the TAP summary that scripts/test-strict.mjs
// parses, so the fixture server is closed once every test in this file finished.
after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;

// --- fixture executables -----------------------------------------------------
const binDir = path.join(root, 'bin');
mkdirSync(binDir);
const shim = (name, body, exitCode = 0) => {
  const file = path.join(binDir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};
// Ready Ollama: serves the catalog and tool capabilities on the default port.
shim('ollama', `
if (process.argv.includes('serve')) {
  const { createServer } = require('node:http');
  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/api/tags')) { res.end(JSON.stringify({ models: [{ model: 'tiny:latest', size: 123456789, details: { parameter_size: '1B', quantization_level: 'Q4' } }] })); return; }
    if (req.url.endsWith('/api/show')) { res.end(JSON.stringify({ capabilities: ['completion', 'tools'] })); return; }
    res.statusCode = 404; res.end('{}');
  });
  srv.listen(11434, '127.0.0.1');
  setInterval(() => {}, 1 << 30);
}
`);
shim('claude', `console.log('FAKE_CLAUDE_RAN ' + JSON.stringify(process.argv.slice(2))); process.exit(Number(process.env.CLAUDE_EXIT ?? 0));`);
// Exiting Ollama for the "exited before readiness" scenario lives in its own dir.
const exitBin = path.join(root, 'exit-bin');
mkdirSync(exitBin);
writeFileSync(path.join(exitBin, 'ollama'), `#!${process.execPath}\nprocess.exit(1);\n`);
chmodSync(path.join(exitBin, 'ollama'), 0o755);
// Never-ready Ollama: stays alive but answers 503.
const stuckBin = path.join(root, 'stuck-bin');
mkdirSync(stuckBin);
writeFileSync(path.join(stuckBin, 'ollama'), `#!${process.execPath}
if (process.argv.includes('serve')) {
  const { createServer } = require('node:http');
  const srv = createServer((req, res) => { res.statusCode = 503; res.end('{}'); });
  srv.listen(11434, '127.0.0.1');
  setInterval(() => {}, 1 << 30);
}
`);
chmodSync(path.join(stuckBin, 'ollama'), 0o755);

// Fake ACP agent used by launchGemini through the real spawn path.
const agy = shim('agy', `
const mode = process.env.AGY_MODE ?? 'normal';
if (!process.argv.includes('acp')) { console.log('FAKE_AGY_VERSION 1.0.0'); process.exit(0); }
(async () => {
  const { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } = await import(process.env.SDK_URL);
  const { Readable, Writable } = await import('node:stream');
  const A = methods.agent;
  const app = agent({ name: 'agy-fixture' });
  let current = 'a';
  let cancelled = false, cancelWaiter = null;
  const catalog = () => (mode === 'no-model' ? [] : [{ type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: current, options: [{ value: 'a', name: 'Model A' }, { value: 'b', name: 'Model B' }] }]);
  app.onRequest(A.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'antigravity', version: '1' }, agentCapabilities: {}, authMethods: [] }));
  app.onRequest(A.session.new, () => {
    if (mode === 'auth-error') throw new RequestError(-32000, 'authenticate first');
    return { sessionId: 's', configOptions: catalog() };
  });
  app.onRequest(A.session.setConfigOption, ({ params }) => { current = params.value; return { configOptions: catalog() }; });
  app.onRequest(A.session.prompt, async ({ client }) => {
    let onCancel = null;
    if (mode === 'slow') {
      // A live tool event tells the driver the turn is really active, so it can
      // send Ctrl+C deterministically instead of after a fixed delay.
      await client.notify(methods.client.session.update, { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'read', status: 'pending' } });
      const waitCancel = new Promise((r) => { onCancel = r; });
      cancelWaiter = () => onCancel?.();
      await waitCancel;
      return { stopReason: 'cancelled' };
    }
    if (cancelled) return { stopReason: 'cancelled' };
    await client.notify(methods.client.session.update, { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'read', status: 'pending' } });
    await client.notify(methods.client.session.update, { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native answer' } } });
    // Give the client a moment to consume the notifications while the turn is
    // still active (the report is dropped once the prompt promise resolves).
    await new Promise((r) => setTimeout(r, 80));
    return { stopReason: 'end_turn' };
  });
  app.onNotification(A.session.cancel, () => { cancelled = true; cancelWaiter?.(); });
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  app.connect(stream);
  if (mode === 'drop') setTimeout(() => process.exit(0), 250);
})().catch((e) => { console.error(e); process.exit(1); });
`);

// --- child driver ------------------------------------------------------------
const driver = path.join(root, 'driver.mjs');
writeFileSync(driver, `
import * as fs from 'node:fs';
const { PassThrough } = await import('node:stream');
const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);

const mode = process.argv[2];
const startRepl = async (argv, opts) => { console.log('STARTREPL ' + JSON.stringify({ argv, connection: opts?.connection ?? null })); };

// Prompt-driven answer pump: each expected prompt substring releases one line.
const waits = [];
let stdin;
function fakeTty(script) {
  stdin = new PassThrough();
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  for (const [match, answer] of script) waits.push({ match, answer, fed: false });
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    const s = String(chunk);
    const r = orig(chunk, ...rest);
    // One answer per prompt chunk keeps buffered answers from being consumed
    // by the wrong readline instance.
    for (const w of waits) {
      if (!w.fed && s.includes(w.match)) { w.fed = true; setTimeout(() => stdin.write(w.answer + '\\n'), 20); break; }
    }
    return r;
  };
}
// Accelerate only the 500 ms readiness polling delay.
const tp = require('node:timers/promises');
const realDelay = tp.setTimeout;
tp.setTimeout = (ms, value, opts) => realDelay(ms === 500 ? 25 : ms, value, opts);
require('node:module').syncBuiltinESMExports();

const env = process.env;
let result;
try {
  if (mode.startsWith('local-')) {
    const { launchLocal, localCommand } = await import(env.LOCAL_URL);
    if (mode === 'local-ok') result = await launchLocal(['--local', 'custom', '--local-url', env.SERVER_URL, '--local-model', 'm-one'], startRepl);
    else if (mode === 'local-models-fail') result = await launchLocal(['--local', 'ollama', '--local-model', 'x'], startRepl);
    else if (mode === 'local-start-ok') result = await launchLocal(['--local', 'ollama', '--local-start', '--local-model', 'tiny:latest'], startRepl);
    else if (mode === 'local-start-exits') result = await launchLocal(['--local', 'ollama', '--local-start', '--local-model', 'x'], startRepl);
    else if (mode === 'local-start-stuck') result = await launchLocal(['--local', 'ollama', '--local-start', '--local-model', 'x'], startRepl);
    else if (mode === 'local-start-missing') result = await launchLocal(['--local', 'ollama', '--local-start', '--local-model', 'x'], startRepl);
    else if (mode === 'local-no-model') result = await launchLocal(['--local', 'custom', '--local-url', env.SERVER_URL], startRepl);
    else if (mode === 'local-select-ok' || mode === 'local-select-bad') {
      fakeTty([['Select local model: ', mode === 'local-select-bad' ? '9' : '1']]);
      result = await launchLocal(['--local', 'custom', '--local-url', env.SERVER_URL], startRepl);
    } else if (mode === 'local-bad-option') result = await launchLocal(['--local', 'custom', '--bogus'], startRepl);
    else if (mode === 'local-command') result = await localCommand(['models', '--local', 'custom', '--local-url', env.SERVER_URL]);
    else if (mode === 'local-command-status') result = await localCommand(['status', '--local', 'custom', '--local-url', env.SERVER_URL]);
    else if (mode === 'local-command-usage') result = await localCommand(['nope']);
    else if (mode === 'local-command-extra') result = await localCommand(['models', '--local', 'custom', '--local-url', env.SERVER_URL, '--prompt', 'x']);
  } else if (mode.startsWith('native-')) {
    const { launchClaude, launchGemini, nativeAuthCommand, nativeWorkspace } = await import(env.NATIVE_URL);
    if (mode === 'native-workspace') {
      console.log('WS0 ' + await nativeWorkspace([]));
      try { await nativeWorkspace(['--prompt', 'x']); } catch (e) { console.log('WSERR ' + e.message); }
      const dir = fs.mkdtempSync(process.env.TMPROOT + '/ws-');
      fs.writeFileSync(dir + '/f.txt', 'x');
      console.log('WS1 ' + await nativeWorkspace(['--workspace', dir]));
      try { await nativeWorkspace(['--workspace', dir + '/f.txt']); } catch (e) { console.log('WSERR ' + e.message); }
    } else if (mode === 'native-tty-required') {
      result = await launchClaude([]);
    } else if (mode === 'native-claude-ok' || mode === 'native-claude-no' || mode === 'native-claude-exit' || mode === 'native-claude-usage') {
      fakeTty([['accept the provider terms (yes/no): ', mode === 'native-claude-no' ? 'no' : 'yes']]);
      if (mode === 'native-claude-usage') result = await nativeAuthCommand('claude', ['usage']);
      else result = await launchClaude([]);
    } else if (mode === 'native-claude-login') {
      fakeTty([]);
      result = await nativeAuthCommand('claude', ['login']);
    } else if (mode === 'native-auth-help') {
      fakeTty([]);
      result = await nativeAuthCommand('gemini', []);
      await nativeAuthCommand('gemini', ['logout']);
      await nativeAuthCommand('gemini', ['status']);
      await nativeAuthCommand('claude', ['bogus']);
    } else if (mode === 'native-auth-extra') {
      result = await nativeAuthCommand('claude', ['login', 'extra']);
    } else if (mode === 'native-gemini-version') {
      fakeTty([]);
      result = await nativeAuthCommand('gemini', ['version']);
    } else if (mode === 'native-gemini-flow') {
      fakeTty([
        ['accept the provider terms (yes/no): ', 'yes'],
        ['agy> ', 'hello'],
        ['agy> ', '/model'],
        ['Select model (blank keeps current): ', '2'],
        ['agy> ', '/exit'],
      ]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-cancel') {
      // First Ctrl+C is released only once the slow turn rendered its live tool
      // event, so it always lands while the turn is active; the second press at
      // the next prompt closes the agent.
      fakeTty([
        ['accept the provider terms (yes/no): ', 'yes'],
        ['agy> ', 'slow prompt'],
        ['[Native tool] read — pending', '\\x03'],
        ['agy> ', '\\x03'],
      ]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-blank') {
      fakeTty([
        ['accept the provider terms (yes/no): ', 'yes'],
        ['agy> ', '/model'],
        ['Select model (blank keeps current): ', ''],
        ['agy> ', '/exit'],
      ]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-bad-model') {
      fakeTty([
        ['accept the provider terms (yes/no): ', 'yes'],
        ['agy> ', '/model'],
        ['Select model (blank keeps current): ', '9'],
      ]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-no-model') {
      fakeTty([
        ['accept the provider terms (yes/no): ', 'yes'],
        ['agy> ', '/model'],
        ['agy> ', '/exit'],
      ]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-missing') {
      fakeTty([['accept the provider terms (yes/no): ', 'yes']]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-auth-error' || mode === 'native-gemini-drop') {
      fakeTty([['accept the provider terms (yes/no): ', 'yes']]);
      result = await launchGemini([]);
    } else if (mode === 'native-gemini-bad-workspace') {
      fakeTty([['accept the provider terms (yes/no): ', 'yes']]);
      result = await launchGemini(['--prompt', 'x']);
    }
  }
  console.log('DRIVER_OK');
} catch (e) {
  console.log('DRIVER_ERR ' + String(e && e.message));
}
`);

const baseEnv = { ...process.env, LOCAL_URL: localUrl, NATIVE_URL: nativeUrl, SDK_URL: sdkUrl, SERVER_URL: endpoint, TMPROOT: root, SCI_AGENT_FIXTURE_ROOT: root };
const execFileP = promisify(execFile);
// Windows cannot run the `#!` fixtures and cannot be given a `.cmd` shim, so the
// child driver preloads test/support/win-fixture-exec.mjs (see that file).
const win32 = process.platform === 'win32';
const winPreload = win32 ? ['--import', new URL('./support/win-fixture-exec.mjs', import.meta.url).href] : [];
// Scenarios are spawned asynchronously so this file's fixture servers keep
// answering while the child runs (a sync spawn would block the event loop and
// every probe would time out).
const run = async (mode, env = {}) => {
  const { stdout } = await execFileP(process.execPath, [...winPreload, driver, mode], {
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    timeout: 120000,
  });
  return stdout;
};
// A PATH that offers none of the fixture executables.
const plainBin = path.join(root, 'plain-bin');
if (win32) mkdirSync(plainBin);
const plainPath = win32 ? plainBin : '/usr/bin:/bin:/usr/local/bin';
const onPath = (dir) => [dir, plainPath].join(path.delimiter);

test('launchLocal advertises the local connection and hands the REPL the provider', async () => {
  const out = await run('local-ok', { PATH: plainPath });
  assert.match(out, /Local inference: m-one @ /);
  assert.match(out, /STARTREPL .*"kind":"local-model","model":"m-one"/);
});

test('launchLocal reports the runtime hint when the server is unreachable', async () => {
  const out = await run('local-models-fail', { PATH: plainPath });
  assert.match(out, /DRIVER_ERR .*Install Ollama from https:\/\/ollama\.com/);
});

test('launchLocal --local-start waits for readiness and uses the started Ollama server', async () => {
  const out = await run('local-start-ok', { PATH: onPath(binDir) });
  assert.match(out, /Local inference: tiny:latest @ http:\/\/127\.0\.0\.1:11434\/v1/);
  assert.match(out, /STARTREPL .*"kind":"local-model"/);
});

test('launchLocal --local-start fails when the server exits early', async () => {
  const out = await run('local-start-exits', { PATH: onPath(exitBin) });
  assert.match(out, /DRIVER_ERR .*Ollama server exited before readiness/);
});

test('launchLocal --local-start fails politely when readiness never arrives', async () => {
  const out = await run('local-start-stuck', { PATH: onPath(stuckBin) });
  assert.match(out, /DRIVER_ERR .*Ollama server did not become ready/);
});

test('launchLocal --local-start asks for the manual install when Ollama is missing', async () => {
  const out = await run('local-start-missing', { PATH: plainPath });
  assert.match(out, /DRIVER_ERR .*Install Ollama from https:\/\/ollama\.com/);
});

test('launchLocal requires --local-model in non-interactive runs and validates selections', async () => {
  const missing = await run('local-no-model', { PATH: plainPath });
  assert.match(missing, /DRIVER_ERR .*Non-interactive local mode requires --local-model <listed model>/);
  const chosen = await run('local-select-ok', { PATH: plainPath });
  assert.match(chosen, /STARTREPL .*"model":"m-one"/);
  const invalid = await run('local-select-bad', { PATH: plainPath });
  assert.match(invalid, /DRIVER_ERR .*Invalid local model selection/);
  const option = await run('local-bad-option', { PATH: plainPath });
  assert.match(option, /DRIVER_ERR .*Unsupported local option: --bogus/);
});

test('localCommand prints reachability and validates its option surface', async () => {
  const modelsOut = await run('local-command', { PATH: plainPath });
  assert.match(modelsOut, /Other local OpenAI-compatible server reachable at http:\/\/127\.0\.0\.1:\d+\/v1 \| 2 model\(s\)/);
  assert.match(modelsOut, /2\. m-two/);
  const statusOut = await run('local-command-status', { PATH: plainPath });
  assert.match(statusOut, /2 model\(s\)/);
  const usage = await run('local-command-usage', { PATH: plainPath });
  assert.match(usage, /sci-agent local models\|status --local <runtime>/);
  const extra = await run('local-command-extra', { PATH: plainPath });
  assert.match(extra, /DRIVER_ERR .*Only runtime and endpoint options are allowed/);
});

test('nativeWorkspace accepts only a real directory', async () => {
  const out = await run('native-workspace', { PATH: plainPath });
  // nativeWorkspace([]) resolves the driver's cwd; compare against the real one
  // instead of assuming POSIX separators.
  const cwd = realpathSync(process.cwd()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(out, new RegExp('^WS0 ' + cwd + '$', 'm'));
  assert.match(out, /WSERR Native agent modes accept only --workspace <directory>/);
  assert.match(out, /WSERR Workspace must be a directory/);
});

test('launchClaude requires a TTY, records consent and runs the official binary', async () => {
  const noTty = await run('native-tty-required', { PATH: plainPath });
  assert.match(noTty, /DRIVER_ERR .*Native agent sessions require an interactive terminal/);
  const ok = await run('native-claude-ok', { PATH: onPath(binDir) });
  assert.match(ok, /Claude Code — native local agent session/);
  assert.match(ok, /FAKE_CLAUDE_RAN \[\]/);
  const declined = await run('native-claude-no', { PATH: onPath(binDir) });
  assert.match(declined, /DRIVER_ERR .*Cancelled/);
  const exited = await run('native-claude-exit', { PATH: onPath(binDir), CLAUDE_EXIT: '2' });
  assert.match(exited, /DRIVER_ERR .*claude exited \(2\)/);
});

test('launchClaude reports the install hint when the binary is missing', async () => {
  const out = await run('native-claude-ok', { PATH: plainPath });
  assert.match(out, /DRIVER_ERR .*Install the official claude CLI/);
});

test('nativeAuthCommand covers text commands, usage and extra-flag rejection', async () => {
  const usage = await run('native-claude-usage', { PATH: plainPath });
  assert.match(usage, /https:\/\/claude\.ai\/settings\/usage/);
  const help = await run('native-auth-help', { PATH: plainPath });
  assert.match(help, /sci-agent auth gemini login \| status \| logout \| version \| native \| usage/);
  assert.match(help, /Run the official agy CLI and use \/logout/);
  assert.match(help, /For account and usage status, open the official agy CLI/);
  const extra = await run('native-auth-extra', { PATH: plainPath });
  assert.match(extra, /DRIVER_ERR .*do not accept extra flags/);
});

test('nativeAuthCommand runs the official Claude and agy binaries for account actions', async () => {
  const login = await run('native-claude-login', { PATH: onPath(binDir) });
  assert.match(login, /FAKE_CLAUDE_RAN \["auth","login"\]/);
  const version = await run('native-gemini-version', { PATH: onPath(binDir) });
  assert.match(version, /FAKE_AGY_VERSION 1\.0\.0/);
});

test('launchGemini drives the ACP session end to end', async () => {
  const out = await run('native-gemini-flow', { PATH: onPath(binDir), AGY_MODE: 'normal' });
  assert.match(out, /Connected native ACP agent: antigravity/);
  assert.match(out, /\[Native tool\] read — pending/);
  assert.match(out, /native answer/);
  assert.match(out, /1\. Model A \[current\]/);
  assert.match(out, /Native model: Model B/);
  assert.match(out, /\[Native turn: end_turn\]/);
  assert.match(out, /DRIVER_OK/);
});

test('launchGemini cancels the active turn on Ctrl+C and closes on the second press', async () => {
  const out = await run('native-gemini-cancel', { PATH: onPath(binDir), AGY_MODE: 'slow' });
  assert.match(out, /Cancelling native turn… Press Ctrl\+C again to close the agent\./);
  assert.match(out, /\[Native turn: cancelled\]/);
  assert.match(out, /DRIVER_OK/);
});

test('launchGemini keeps the current model on a blank answer and rejects invalid picks', async () => {
  const blank = await run('native-gemini-blank', { PATH: onPath(binDir), AGY_MODE: 'normal' });
  assert.match(blank, /DRIVER_OK/);
  assert.match(blank, /1\. Model A \[current\]/);
  assert.doesNotMatch(blank, /Native model: Model B/);
  const bad = await run('native-gemini-bad-model', { PATH: onPath(binDir), AGY_MODE: 'normal' });
  assert.match(bad, /DRIVER_ERR .*Invalid model selection/);
  const noModel = await run('native-gemini-no-model', { PATH: onPath(binDir), AGY_MODE: 'no-model' });
  assert.match(noModel, /did not advertise a model selector/);
});

test('launchGemini maps ACP authentication errors and missing binaries to clear messages', async () => {
  const auth = await run('native-gemini-auth-error', { PATH: onPath(binDir), AGY_MODE: 'auth-error', NATIVE_URL: nativeUrl });
  assert.match(auth, /DRIVER_ERR .*Native agent authentication required; run sci-agent auth gemini login and retry/);
  const missing = await run('native-gemini-missing', { PATH: plainPath });
  assert.match(missing, /DRIVER_ERR .*Install official Antigravity CLI with ACP support/);
});

test('launchGemini closes cleanly when the agent connection drops', async () => {
  const out = await run('native-gemini-drop', { PATH: onPath(binDir), AGY_MODE: 'drop' });
  assert.match(out, /DRIVER_OK/);
});
