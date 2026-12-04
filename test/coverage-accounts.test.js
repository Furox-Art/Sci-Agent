// Coverage for the account CLIs: packages/cli/src/chatgpt-cli.js,
// packages/cli/src/provider-cli.js, the top-level error handler in
// packages/cli/bin/sci-agent.js and the SDK-facing parts of
// packages/core/src/auth/copilot-provider.js.
//
// Every interactive scenario runs in a child "driver" process: the terminal is
// simulated with a fake TTY plus a prompt-driven answer pump, the credential
// vault lives under a throw-away HOME, network calls are served by a fake
// global fetch (synthetic RSA-signed ID tokens, no real network), the browser
// opener is an xdg-open fixture that loops the OAuth callback back to the
// sign-in listener, and the Microsoft Copilot SDK is replaced through an ESM
// loader hook by a fixture module. Child-process coverage is merged by the
// node:test runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CopilotProvider, copilotSessionConfig, parseCopilotReply } from '../packages/core/src/auth/copilot-provider.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'sciagent-accounts-'));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });

const repoUrl = new URL('../', import.meta.url).href;
const sdkUrl = new URL('../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js', import.meta.url).href;
const binPath = fileURLToPath(new URL('../packages/cli/bin/sci-agent.js', import.meta.url));
const execFileP = promisify(execFile);
// Windows cannot run the `#!` fixtures and cannot be given a `.cmd` shim, so the
// child drivers preload test/support/win-fixture-exec.mjs (see that file).
const win32 = process.platform === 'win32';
const winPreload = win32 ? ['--import', new URL('./support/win-fixture-exec.mjs', import.meta.url).href] : [];
// A PATH that offers none of the fixture executables.
const plainBin = path.join(root, 'plain-bin');
if (win32) mkdirSync(plainBin);
const plainPath = win32 ? plainBin : '/usr/bin:/bin:/usr/local/bin';
const onPath = (dir) => [dir, plainPath].join(path.delimiter);

// --- fixture executables -----------------------------------------------------
const binMain = path.join(root, 'bin');
const binBrowserOk = path.join(root, 'bin-browser-ok');
const binBrowserExit = path.join(root, 'bin-browser-exit');
const binCopilotFail = path.join(root, 'bin-copilot-fail');
const binEmpty = path.join(root, 'bin-empty');
for (const dir of [binMain, binBrowserOk, binBrowserExit, binCopilotFail, binEmpty]) mkdirSync(dir);
const writeBin = (dir, name, body) => {
  const file = path.join(dir, name);
  writeFileSync(file, '#!' + process.execPath + '\n' + body + '\n');
  chmodSync(file, 0o755);
  return file;
};
// Browser-opener fixture: records the authorization URL and completes the OAuth
// loopback callback with a synthetic code and an issued client id. POSIX uses
// `xdg-open <url>`; Windows uses `rundll32.exe url.dll,FileProtocolHandler <url>`,
// so the same body is installed under both names with the matching argument.
const oauthOpener = (urlExpr) => String.raw`
const fs = require('node:fs');
const http = require('node:http');
const url = ${urlExpr};
fs.writeFileSync(process.env.AUTH_URL_FILE, url);
const u = new URL(url);
const redirect = u.searchParams.get('redirect_uri');
if (!redirect) process.exit(3);
const cb = new URL(redirect);
cb.searchParams.set('state', u.searchParams.get('state'));
cb.searchParams.set('code', 'synthetic-code');
const cid = u.searchParams.get('client_id');
cb.searchParams.set('client_id', /^oaiapp_/.test(cid || '') ? cid : 'oaiapp_test_registration');
http.get(cb, res => { res.resume(); process.exit(res.statusCode === 200 ? 0 : 4); }).on('error', () => process.exit(5));
`;
writeBin(binMain, 'xdg-open', oauthOpener('process.argv[2]'));
writeBin(binMain, 'rundll32.exe', oauthOpener('process.argv[process.argv.length - 1]'));
writeBin(binBrowserOk, 'xdg-open', 'process.exit(0);');
writeBin(binBrowserOk, 'rundll32.exe', 'process.exit(0);');
writeBin(binBrowserExit, 'xdg-open', 'process.exit(1);');
writeBin(binBrowserExit, 'rundll32.exe', 'process.exit(1);');
// Official Copilot CLI fixture: a successful `copilot login` records itself so
// the SDK fixture switches to the authenticated account on the retry.
writeBin(binMain, 'copilot', String.raw`
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.env.HOME, '.copilot-login-done'), 'ok');
`);
writeBin(binCopilotFail, 'copilot', 'process.exit(1);');
writeBin(binMain, 'claude', String.raw`
console.log('FAKE_CLAUDE_RAN ' + JSON.stringify(process.argv.slice(2)));
process.exit(0);
`);
// Minimal ACP agent so providerMenu option 6 can run the real launchGemini path.
writeBin(binMain, 'agy', String.raw`
const mode = process.env.AGY_MODE ?? 'normal';
if (!process.argv.includes('acp')) { console.log('FAKE_AGY_VERSION 1.0.0'); process.exit(0); }
(async () => {
  const { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } = await import(process.env.SDK_URL);
  const { Readable, Writable } = await import('node:stream');
  const A = methods.agent;
  const app = agent({ name: 'agy-fixture' });
  app.onRequest(A.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'antigravity', version: '1' }, agentCapabilities: {}, authMethods: [] }));
  app.onRequest(A.session.new, () => {
    if (mode === 'auth-error') throw new RequestError(-32000, 'authenticate first');
    return { sessionId: 's', configOptions: [] };
  });
  app.onRequest(A.session.prompt, async ({ client }) => {
    await client.notify(methods.client.session.update, { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native answer' } } });
    await new Promise(r => setTimeout(r, 80));
    return { stopReason: 'end_turn' };
  });
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  app.connect(stream);
})().catch(e => { console.error(e); process.exit(1); });
`);

// --- fake Microsoft Copilot SDK ----------------------------------------------
writeBin(binEmpty, 'unused-placeholder', 'process.exit(0);');
writeFileSync(path.join(root, 'copilot-sdk-fixture.mjs'), String.raw`
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
const done = path.join(homedir(), '.copilot-login-done');
const authed = () => process.env.FAKE_COPILOT === 'ok' || (process.env.FAKE_COPILOT === 'unauth' && existsSync(done));
export class CopilotClient {
  constructor(opts) { this.opts = opts; }
  async start() {
    if (process.env.FAKE_COPILOT === 'fail-start') throw new Error('fake copilot start failure');
  }
  async getAuthStatus() {
    return authed()
      ? { isAuthenticated: true, authType: 'user', login: 'octocat', host: 'https://github.com' }
      : { isAuthenticated: false };
  }
  async listModels() {
    if (process.env.FAKE_COPILOT_MODELS === 'none') return [{ id: 'byok-model', provider: { kind: 'loki' } }];
    return [
      { id: 'cp-model-a', name: 'Copilot Model A', provider: { kind: 'copilot' } },
      { id: 'cp-model-b', name: 'Copilot Model B', provider: { kind: 'copilot' } },
      { id: 'byok-model', provider: { kind: 'loki' } },
    ];
  }
  async createSession() { return { sessionId: 's1', sendAndWait: async () => ({ data: { content: 'ok' } }), disconnect: async () => {}, abort: async () => {} }; }
  async stop() {}
  async deleteSession() {}
}
export const RuntimeConnection = { forSpawnedStdio: o => o };
`);
writeFileSync(path.join(root, 'sdk-loader.mjs'), String.raw`
const target = new URL('./copilot-sdk-fixture.mjs', import.meta.url).href;
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@microsoft/copilot-sdk') return { url: target, shortCircuit: true };
  return nextResolve(specifier, context);
}
`);
const hookPath = path.join(root, 'sdk-hook.mjs');
writeFileSync(hookPath, "import { register } from 'node:module';\nregister('./sdk-loader.mjs', import.meta.url);\n");

// --- child driver ------------------------------------------------------------
const driverPath = path.join(root, 'driver.mjs');
writeFileSync(driverPath, String.raw`
import * as fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { createSign, generateKeyPairSync } from 'node:crypto';

const mode = process.argv[2];
const env = process.env;
const REPO = env.REPO_ROOT_URL;
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const PASS = 'synthetic-vault-passphrase-123';
const planScopes = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'];

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pub = publicKey.export({ format: 'jwk' });
const jwk = { kty: 'RSA', n: pub.n, e: pub.e, kid: 'test', alg: 'RS256', use: 'sig' };
const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const signJwt = payload => {
  const head = b64({ alg: 'RS256', kid: 'test', typ: 'JWT' });
  const body = b64(payload);
  const sig = createSign('RSA-SHA256').update(head + '.' + body).sign(privateKey).toString('base64url');
  return head + '.' + body + '.' + sig;
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const authUrl = () => new URL(fs.readFileSync(env.AUTH_URL_FILE, 'utf8').trim());
globalThis.fetch = async (url, opts = {}) => {
  const target = String(url);
  if (target === ISSUER + '/.well-known/openid-configuration') return json({ issuer: ISSUER, jwks_uri: ISSUER + '/jwks', revocation_endpoint: ISSUER + '/revoke' });
  if (target === ISSUER + '/jwks') return json({ keys: [jwk] });
  if (target === ISSUER + '/api/accounts/oauth/token') {
    const clientId = opts.body.get('client_id');
    let nonce;
    try { nonce = authUrl().searchParams.get('nonce'); } catch { nonce = undefined; }
    const granted = env.FAKE_SCOPE === 'plain' ? 'openid profile email offline_access' : planScopes.join(' ');
    const idToken = signJwt({ iss: ISSUER, aud: clientId, sub: 'synthetic-test-user', exp: Math.floor(Date.now() / 1000) + 3600, nonce, email: 'synthetic@example.invalid' });
    return json({ access_token: 'synthetic-access-token', refresh_token: 'synthetic-refresh-token', token_type: 'Bearer', expires_in: 3600, scope: granted, id_token: idToken });
  }
  if (target === RESOURCE + '/models') {
    const models = env.FAKE_MODELS === 'empty' ? [] : [
      { slug: 'plan-model-a', display_name: 'Plan Model A', visibility: 'list' },
      { slug: 'plan-model-b', display_name: 'Plan Model B', visibility: 'list' },
      { slug: 'hidden-model', display_name: 'Hidden Model', visibility: 'hidden' },
    ];
    return json({ models });
  }
  if (target === ISSUER + '/revoke') return new Response(null, { status: env.FAKE_REVOKE === 'fail' ? 400 : 200 });
  if (target === OPENROUTER_BASE + '/auth/keys') return json({ key: 'sk-or-v1-synthetic-fixture' });
  if (target === OPENROUTER_BASE + '/key') return json({ data: { label: 'Synthetic key', limit: 5, limit_remaining: 4.25, usage: 0.75 } });
  if (target === OPENROUTER_BASE + '/models') {
    const total = Number(env.FAKE_OR_MODELS ?? 2);
    const rows = [];
    for (let i = 1; i <= total; i++) rows.push({ id: 'vendor/model-' + i, name: 'Model ' + i, supported_parameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' } });
    return json({ data: rows });
  }
  throw new Error('Unexpected fetch ' + target);
};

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
    for (const w of waits) {
      if (!w.fed && s.includes(w.match)) { w.fed = true; setTimeout(() => stdin.write(w.answer + '\n'), 20); break; }
    }
    return r;
  };
}
const startRepl = async (argv, opts) => {
  const info = { argv, connection: null, chatgpt: null };
  if (opts?.connection) {
    const c = opts.connection;
    info.connection = { kind: c.kind, model: c.model, label: c.label, chat: typeof c.provider?.chat };
  }
  if (opts?.chatgpt) {
    const g = opts.chatgpt;
    info.chatgpt = { model: g.model, label: g.label, email: g.email, usageUrl: g.usageUrl, chat: typeof g.provider?.chat };
  }
  console.log('STARTREPL ' + JSON.stringify(info));
};
const profile = (over = {}) => ({ id: 'p1', label: 'Synthetic One', email: 'one@example.invalid', clientId: 'oaiapp_test_registration', subject: 'synthetic-test-user', access: 'synthetic-access', refresh: 'synthetic-refresh', idToken: 'synthetic-id', expiresAt: Date.now() + 3600000, earliestRefreshAt: 0, scopes: planScopes.slice(), ...over });
const pendingProfile = () => ({ id: 'p3', label: 'Pending Three', email: '', clientId: 'oaiapp_pending', scopes: [] });
const disconnectedProfile = () => ({ id: 'p2', label: 'Synthetic Two', email: 'two@example.invalid', clientId: 'oaiapp_test_registration', subject: 'synthetic-test-user', scopes: [] });
async function seed(mutator) {
  const { openVault } = await import(new URL('packages/core/src/auth/vault.js', REPO).href);
  const v = await openVault(PASS);
  await mutator(v.state);
  await v.save();
  await v.close();
}
const withKey = state => { state.openrouter = { key: 'sk-or-v1-synthetic-fixture', createdAt: '2026-01-01T00:00:00.000Z' }; };

try {
  if (mode === 'text') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    const { openRouterCommand, copilotCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await authCommand(['bogus']);
    await authCommand(['usage']);
    await openRouterCommand([]);
    await openRouterCommand(['usage']);
    await copilotCommand(['usage']);
    await copilotCommand(['logout']);
    await copilotCommand(['switch']);
    await copilotCommand(['bogus']);
  } else if (mode === 'cg-notty') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await authCommand(['login']);
  } else if (mode === 'cg-vault-missing') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([]);
    await authCommand(['status']);
  } else if (mode === 'cg-create-mismatch') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', 'synthetic-vault-passphrase-999'],
    ]);
    await authCommand(['login']);
  } else if (mode === 'cg-status-empty') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = []; state.active = null; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['status']);
  } else if (mode === 'cg-wrong-pass') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(() => {});
    fakeTty([['Local vault passphrase', 'wrong-passphrase-0001']]);
    await authCommand(['status']);
  } else if (mode === 'cg-status') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile(), pendingProfile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['status']);
  } else if (mode === 'cg-switch-ok') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile(), pendingProfile()]; state.active = null; });
    fakeTty([['Local vault passphrase', PASS], ['Select connection', '1']]);
    await authCommand(['switch']);
  } else if (mode === 'cg-switch-pending') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile(), pendingProfile()]; state.active = null; });
    fakeTty([['Local vault passphrase', PASS], ['Select connection', '2']]);
    await authCommand(['switch']);
  } else if (mode === 'cg-switch-invalid') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile(), pendingProfile()]; state.active = null; });
    fakeTty([['Local vault passphrase', PASS], ['Select connection', '7']]);
    await authCommand(['switch']);
  } else if (mode === 'cg-models') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['models']);
  } else if (mode === 'cg-logout-none') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [pendingProfile()]; state.active = null; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['logout']);
  } else if (mode === 'cg-logout-ok') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['logout']);
  } else if (mode === 'cg-logout-fail') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS]]);
    await authCommand(['logout']);
  } else if (mode === 'cg-login-new') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Confirm local use, eligibility and consent (yes/no): ', 'yes'],
    ]);
    await authCommand(['login']);
  } else if (mode === 'cg-login-existing') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [disconnectedProfile()]; state.active = null; });
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Select connection', '1'],
      ['Confirm local use, eligibility and consent (yes/no): ', 'yes'],
    ]);
    await authCommand(['login']);
  } else if (mode === 'cg-login-add') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [pendingProfile()]; state.active = null; });
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Select connection', '0'],
      ['Confirm local use, eligibility and consent (yes/no): ', 'yes'],
    ]);
    await authCommand(['login']);
  } else if (mode === 'cg-login-cancel') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Confirm local use, eligibility and consent (yes/no): ', 'no'],
    ]);
    await authCommand(['login']);
  } else if (mode === 'cg-login-invalid') {
    const { authCommand } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS], ['Select connection', 'x']]);
    await authCommand(['login']);
  } else if (mode === 'cg-browser') {
    const { browser } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    try {
      await browser('https://evil.example/authorize');
      console.log('BROWSER_ORIGIN_ACCEPTED');
    } catch (e) {
      console.log('BROWSER_ORIGIN ' + e.message);
    }
    process.env.PATH = env.BIN_BROWSER_OK;
    await browser('https://auth.openai.com/synthetic');
    process.env.PATH = env.BIN_BROWSER_EXIT;
    await browser('https://auth.openai.com/synthetic');
    process.env.PATH = env.BIN_EMPTY;
    await browser('https://auth.openai.com/synthetic');
    console.log('BROWSER_DONE');
  } else if (mode === 'lg-prompt') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await launchChatGPT(['--chatgpt', '--prompt', 'x'], startRepl);
  } else if (mode === 'lg-active') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS], ['Choose model: ', '1']]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'lg-sharing-select') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = null; });
    fakeTty([['Local vault passphrase', PASS], ['Select connection', '1'], ['Choose model: ', '1']]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'lg-signin') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Confirm local use, eligibility and consent (yes/no): ', 'yes'],
      ['Choose model: ', '1'],
    ]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'lg-no-sharing') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Confirm local use, eligibility and consent (yes/no): ', 'yes'],
    ]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'lg-no-models') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS]]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'lg-bad-model') {
    const { launchChatGPT } = await import(new URL('packages/cli/src/chatgpt-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Local vault passphrase', PASS], ['Choose model: ', '9']]);
    await launchChatGPT(['--chatgpt'], startRepl);
  } else if (mode === 'or-status-none') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(() => {});
    fakeTty([['Local vault passphrase', PASS]]);
    await openRouterCommand(['status']);
  } else if (mode === 'or-status') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([['Local vault passphrase', PASS]]);
    await openRouterCommand(['status']);
  } else if (mode === 'or-models') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([['Local vault passphrase', PASS]]);
    await openRouterCommand(['models']);
  } else if (mode === 'or-logout-none') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(() => {});
    fakeTty([['Local vault passphrase', PASS]]);
    await openRouterCommand(['logout']);
  } else if (mode === 'or-logout') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([['Local vault passphrase', PASS]]);
    await openRouterCommand(['logout']);
  } else if (mode === 'or-login-new') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Continue with OpenRouter (yes/no): ', 'yes'],
      ['Prefill maximum key spending in USD', '5.00'],
      ['Authorization code', 'fixture-code'],
    ]);
    await openRouterCommand(['login']);
  } else if (mode === 'or-login-replace') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Continue with OpenRouter (yes/no): ', 'yes'],
      ['Prefill maximum key spending in USD', '2.5'],
      ['Authorization code', 'fixture-code'],
    ]);
    await openRouterCommand(['login']);
  } else if (mode === 'or-login-no') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Continue with OpenRouter (yes/no): ', 'no'],
    ]);
    await openRouterCommand(['login']);
  } else if (mode === 'or-login-badlimit') {
    const { openRouterCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Continue with OpenRouter (yes/no): ', 'yes'],
      ['Prefill maximum key spending in USD', 'abc'],
    ]);
    await openRouterCommand(['login']);
  } else if (mode === 'lg-or-prompt') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await launchOpenRouter(['--prompt', 'x'], startRepl);
  } else if (mode === 'lg-or') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Select model', '1'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-connect') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Create local vault passphrase', PASS],
      ['Confirm local vault passphrase', PASS],
      ['Continue with OpenRouter (yes/no): ', 'yes'],
      ['Prefill maximum key spending in USD', '5.00'],
      ['Authorization code', 'fixture-code'],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Select model', '1'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-cancel') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'no'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-empty') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-filter') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Filter model name/id', 'model-25'],
      ['Select model', '1'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-filter-none') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Filter model name/id', 'zzz'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'lg-or-bad-model') {
    const { launchOpenRouter } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Select model', 'x'],
    ]);
    await launchOpenRouter([], startRepl);
  } else if (mode === 'cp-status') {
    const { copilotCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await copilotCommand(['status']);
  } else if (mode === 'cp-models') {
    const { copilotCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await copilotCommand(['models']);
  } else if (mode === 'cp-failstart') {
    const { copilotCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await copilotCommand(['status']);
  } else if (mode === 'cp-login-ok' || mode === 'cp-login-exit' || mode === 'cp-login-missing' || mode === 'cp-login-no') {
    const { copilotCommand } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Run copilot login (yes/no): ', mode === 'cp-login-no' ? 'no' : 'yes']]);
    await copilotCommand(['login']);
  } else if (mode === 'cp-login-win32') {
    const { officialCopilotLogin } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Run copilot login (yes/no): ', 'yes']]);
    await officialCopilotLogin({ platform: 'win32' });
  } else if (mode === 'cp-launch-prompt') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await launchCopilot(['--prompt', 'x'], startRepl);
  } else if (mode === 'cp-launch-othererror') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await launchCopilot([], startRepl);
  } else if (mode === 'cp-launch-unauth') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Run copilot login (yes/no): ', 'yes'],
      ['Use this account and send research prompts/tool results to Copilot (yes/no): ', 'yes'],
      ['Select model', '1'],
    ]);
    await launchCopilot([], startRepl);
  } else if (mode === 'cp-launch-cancel') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Use this account and send research prompts/tool results to Copilot (yes/no): ', 'no']]);
    await launchCopilot([], startRepl);
  } else if (mode === 'cp-launch-nomodels') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Use this account and send research prompts/tool results to Copilot (yes/no): ', 'yes']]);
    await launchCopilot([], startRepl);
  } else if (mode === 'cp-launch-badmodel') {
    const { launchCopilot } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Use this account and send research prompts/tool results to Copilot (yes/no): ', 'yes'], ['Select model', '9']]);
    await launchCopilot([], startRepl);
  } else if (mode === 'menu-chatgpt') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(state => { state.profiles = [profile()]; state.active = 'p1'; });
    fakeTty([['Select: ', '1'], ['Local vault passphrase', PASS], ['Choose model: ', '1']]);
    await providerMenu([], startRepl);
  } else if (mode === 'menu-copilot') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Select: ', '2'],
      ['Use this account and send research prompts/tool results to Copilot (yes/no): ', 'yes'],
      ['Select model', '1'],
    ]);
    await providerMenu([], startRepl);
  } else if (mode === 'menu-openrouter') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    await seed(withKey);
    fakeTty([
      ['Select: ', '3'],
      ['Local vault passphrase', PASS],
      ['Send prompts and selected tool results to OpenRouter and its model providers (yes/no): ', 'yes'],
      ['Select model', '1'],
    ]);
    await providerMenu([], startRepl);
  } else if (mode === 'menu-repl') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Select: ', '4']]);
    await providerMenu(['--demo'], startRepl);
  } else if (mode === 'menu-claude') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Select: ', '5'], ['accept the provider terms (yes/no): ', 'yes']]);
    await providerMenu([], startRepl);
  } else if (mode === 'menu-gemini') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([
      ['Select: ', '6'],
      ['accept the provider terms (yes/no): ', 'yes'],
      ['agy> ', '/exit'],
    ]);
    await providerMenu([], startRepl);
  } else if (mode === 'menu-local') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Select: ', '7']]);
    await providerMenu(['--local-url', 'http://127.0.0.1:1/v1'], startRepl);
  } else if (mode === 'menu-invalid') {
    const { providerMenu } = await import(new URL('packages/cli/src/provider-cli.js', REPO).href);
    fakeTty([['Select: ', '99']]);
    await providerMenu([], startRepl);
  } else {
    throw new Error('Unknown driver mode ' + mode);
  }
  console.log('DRIVER_OK');
} catch (e) {
  console.log('DRIVER_ERR ' + String(e && e.message));
}
`);

// --- child runner ------------------------------------------------------------
const run = async (mode, env = {}) => {
  const home = mkdtempSync(path.join(root, 'home-'));
  const authFile = path.join(root, 'auth-url-' + path.basename(home) + '.txt');
  const childEnv = {
    ...process.env,
    REPO_ROOT_URL: repoUrl,
    HOME: home,
    // os.homedir() reads USERPROFILE on Windows and ignores HOME, so the
    // throw-away vault would otherwise land in the real profile and leak
    // state between scenarios.
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    AUTH_URL_FILE: authFile,
    SDK_URL: sdkUrl,
    // The fixture directory offers xdg-open (OAuth loopback), copilot, claude
    // and agy. Scenarios that need a missing executable override PATH.
    PATH: onPath(binMain),
    FAKE_COPILOT: 'ok',
    BIN_MAIN: binMain,
    BIN_BROWSER_OK: binBrowserOk,
    BIN_BROWSER_EXIT: binBrowserExit,
    BIN_EMPTY: binEmpty,
    SCI_AGENT_FIXTURE_ROOT: root,
    ...env,
  };
  // `--import` needs a file URL: a Windows absolute path parses as the `c:` scheme.
  const { stdout } = await execFileP(process.execPath, ['--import', pathToFileURL(hookPath).href, ...winPreload, driverPath, mode], {
    env: childEnv,
    encoding: 'utf8',
    timeout: 60000,
  });
  return stdout;
};

// --- tests -------------------------------------------------------------------
test('text account commands print their help, usage and provider hand-off text', async () => {
  const out = await run('text');
  assert.match(out, /sci-agent auth login \| status \| switch \| models \| logout \| usage/);
  assert.match(out, /https:\/\/chatgpt\.com\/settings\/usage/);
  assert.match(out, /sci-agent auth openrouter login \| status \| models \| logout \| usage/);
  assert.match(out, /https:\/\/openrouter\.ai\/activity/);
  assert.match(out, /https:\/\/github\.com\/settings\/copilot/);
  assert.match(out, /Run the official Copilot CLI and use \/logout/);
  assert.match(out, /Exit Sci-Agent, run the official Copilot CLI, then \/user switch/);
  assert.match(out, /sci-agent auth copilot login \| status \| models \| switch \| logout \| usage/);
  assert.match(out, /DRIVER_OK/);
});

test('account prompts require a TTY and a vault, and never reuse a wrong passphrase', async () => {
  const notty = await run('cg-notty', { PATH: plainPath });
  assert.match(notty, /DRIVER_ERR Account commands require an interactive local terminal/);
  const missing = await run('cg-vault-missing', { PATH: plainPath });
  assert.match(missing, /DRIVER_ERR No local credential vault\. Sign in first\./);
  const mismatch = await run('cg-create-mismatch', { PATH: onPath(binMain) });
  assert.match(mismatch, /DRIVER_ERR Vault passphrases differ/);
  const wrong = await run('cg-wrong-pass', { PATH: plainPath });
  assert.match(wrong, /DRIVER_ERR Cannot unlock ChatGPT vault: incorrect passphrase or damaged record/);
  const empty = await run('cg-status-empty', { PATH: plainPath });
  assert.match(empty, /No ChatGPT profiles\./);
  assert.match(empty, /DRIVER_OK/);
});

test('auth status, switch, models and logout report profile state and revocation', async () => {
  const status = await run('cg-status');
  assert.match(status, /1\. \[active\] Synthetic One one@example\.invalid — connected; plan usage enabled/);
  assert.match(status, /2\. Pending Three {2}— pending; plan usage disabled/);
  assert.match(status, new RegExp('Manage usage: https://chatgpt.com/settings/usage'));
  const switched = await run('cg-switch-ok');
  assert.match(switched, /1\. \[active\] Synthetic One one@example\.invalid — connected; plan usage enabled/);
  const pending = await run('cg-switch-pending');
  assert.match(pending, /DRIVER_ERR Complete this registration via auth login/);
  const invalid = await run('cg-switch-invalid');
  assert.match(invalid, /DRIVER_ERR Invalid connection selection/);
  const models = await run('cg-models');
  assert.match(models, /plan-model-a — Plan Model A/);
  assert.match(models, /plan-model-b — Plan Model B/);
  assert.doesNotMatch(models, /hidden-model/);
  const none = await run('cg-logout-none');
  assert.match(none, /No active account\./);
  const revoked = await run('cg-logout-ok');
  assert.match(revoked, /Sign out Synthetic One one@example\.invalid/);
  assert.match(revoked, /^Signed out\.$/m);
  const local = await run('cg-logout-fail', { FAKE_REVOKE: 'fail' });
  assert.match(local, /Local credentials removed; remote revocation not confirmed\. Disconnect the app in ChatGPT Settings: https:\/\/chatgpt\.com\/settings\/usage/);
});

test('auth login registers, reconnects, can add an account and validates selections', async () => {
  const fresh = await run('cg-login-new');
  assert.match(fresh, /ChatGPT plan usage enabled/);
  assert.match(fresh, /DRIVER_OK/);
  const existing = await run('cg-login-existing');
  assert.match(existing, /Synthetic Two synthetic@example\.invalid — ChatGPT plan usage enabled/);
  assert.match(existing, /DRIVER_OK/);
  const add = await run('cg-login-add');
  assert.match(add, /0\. Continue with ChatGPT — add an account/);
  assert.match(add, /Connection [0-9a-f]{8} synthetic@example\.invalid — ChatGPT plan usage enabled/);
  const cancelled = await run('cg-login-cancel');
  assert.match(cancelled, /DRIVER_ERR ChatGPT sign-in cancelled/);
  const invalid = await run('cg-login-invalid');
  assert.match(invalid, /DRIVER_ERR Invalid connection selection/);
});

test('browser opens only the ChatGPT origin and falls back to printing the URL', async () => {
  const out = await run('cg-browser');
  assert.match(out, /BROWSER_ORIGIN Unexpected sign-in destination/);
  assert.equal(out.match(/Open this authorization URL in your local browser:/g)?.length, 2);
  assert.match(out, /BROWSER_DONE/);
  assert.match(out, /DRIVER_OK/);
});

test('launchChatGPT gates prompts, sharing, model listing and selection', async () => {
  const prompt = await run('lg-prompt', { PATH: plainPath });
  assert.match(prompt, /DRIVER_ERR ChatGPT plan mode is interactive only; use --chatgpt without --prompt/);
  const active = await run('lg-active');
  assert.match(active, /Active ChatGPT connection: Synthetic One one@example\.invalid/);
  assert.match(active, /1\. Plan Model A \(plan-model-a\)/);
  assert.match(active, /STARTREPL \{"argv":\[\],"connection":null,"chatgpt":\{"model":"plan-model-a","label":"Synthetic One","email":"one@example\.invalid","usageUrl":"https:\/\/chatgpt\.com\/settings\/usage","chat":"function"\}\}/);
  // The profile list is printed before selection, so it carries no [active]
  // marker; it is reused through select() without a fresh sign-in.
  const selected = await run('lg-sharing-select');
  assert.match(selected, /1\. Synthetic One one@example\.invalid — connected; plan usage enabled/);
  assert.match(selected, /0\. Continue with ChatGPT — add an account/);
  assert.match(selected, /STARTREPL .*"model":"plan-model-a"/);
  const signedIn = await run('lg-signin');
  assert.match(signedIn, /STARTREPL .*"model":"plan-model-a"/);
  const noSharing = await run('lg-no-sharing', { FAKE_SCOPE: 'plain' });
  assert.match(noSharing, /Signed in; plan usage not granted/);
  assert.match(noSharing, /DRIVER_ERR ChatGPT plan usage permission is required/);
  const noModels = await run('lg-no-models', { FAKE_MODELS: 'empty' });
  assert.match(noModels, /DRIVER_ERR No ChatGPT models available for this connection/);
  const badModel = await run('lg-bad-model');
  assert.match(badModel, /DRIVER_ERR Invalid model selection/);
});

test('OpenRouter commands report connection state, catalog and local key removal', async () => {
  const none = await run('or-status-none');
  assert.match(none, /^Not connected$/m);
  const status = await run('or-status');
  assert.match(status, /"label": "Synthetic key"/);
  assert.match(status, /"limitRemaining": 4\.25/);
  const models = await run('or-models');
  assert.match(models, /vendor\/model-1 — Model 1/);
  const logoutNone = await run('or-logout-none');
  assert.match(logoutNone, /^Not connected$/m);
  const logout = await run('or-logout');
  assert.match(logout, /Local key removed\. Remote key remains valid until you revoke it: https:\/\/openrouter\.ai\/keys\/[0-9a-f]{64}/);
  const login = await run('or-login-new');
  assert.match(login, /Open this authorization URL in your local browser:/);
  assert.match(login, /Authorize in OpenRouter and paste its one-time code below \(expires in 10 minutes\)\./);
  assert.match(login, /OpenRouter connected\. Manage key: https:\/\/openrouter\.ai\/keys\/[0-9a-f]{64}/);
  assert.doesNotMatch(login, /Previous key was replaced locally/);
  const replace = await run('or-login-replace');
  assert.match(replace, /Previous key was replaced locally\. Revoke it manually if no longer needed/);
  const refused = await run('or-login-no');
  assert.match(refused, /DRIVER_ERR Cancelled/);
  const badLimit = await run('or-login-badlimit');
  assert.match(badLimit, /DRIVER_ERR Invalid USD limit/);
});

test('launchOpenRouter connects, lists, filters and validates models', async () => {
  const prompt = await run('lg-or-prompt', { PATH: plainPath });
  assert.match(prompt, /DRIVER_ERR OpenRouter account mode is interactive only/);
  const launch = await run('lg-or');
  assert.match(launch, /OpenRouter: Synthetic key \| Remaining key limit \(USD\): 4\.25/);
  assert.match(launch, /Requests use your OpenRouter credits\. https:\/\/openrouter\.ai\/keys\/[0-9a-f]{64}/);
  assert.match(launch, /STARTREPL .*"kind":"openrouter-account","model":"vendor\/model-1","label":"OpenRouter: Synthetic key"/);
  const connect = await run('lg-or-connect');
  assert.match(connect, /OpenRouter connected\. Manage key:/);
  assert.match(connect, /STARTREPL .*"kind":"openrouter-account","model":"vendor\/model-1"/);
  const cancelled = await run('lg-or-cancel');
  assert.match(cancelled, /DRIVER_ERR Cancelled/);
  const empty = await run('lg-or-empty', { FAKE_OR_MODELS: '0' });
  assert.match(empty, /DRIVER_ERR No supported models available/);
  const filtered = await run('lg-or-filter', { FAKE_OR_MODELS: '31' });
  assert.match(filtered, /Filter model name\/id \(blank = all\): /);
  assert.match(filtered, /1\. Model 25 \(vendor\/model-25\) \| USD\/token input 0\.000001 output 0\.000002/);
  assert.match(filtered, /STARTREPL .*"model":"vendor\/model-25"/);
  const noMatch = await run('lg-or-filter-none', { FAKE_OR_MODELS: '31' });
  assert.match(noMatch, /DRIVER_ERR No matching models; restart and choose another filter/);
  const bad = await run('lg-or-bad-model');
  assert.match(bad, /DRIVER_ERR Invalid model selection/);
});

test('Copilot commands surface the official login flow and the filtered catalog', async () => {
  const status = await run('cp-status');
  assert.match(status, /GitHub Copilot: octocat/);
  const models = await run('cp-models');
  assert.match(models, /cp-model-a — Copilot Model A/);
  assert.match(models, /cp-model-b — Copilot Model B/);
  assert.doesNotMatch(models, /byok-model/);
  const failStart = await run('cp-failstart', { FAKE_COPILOT: 'fail-start' });
  assert.match(failStart, /DRIVER_ERR fake copilot start failure/);
  const loginOk = await run('cp-login-ok', { PATH: onPath(binMain) });
  assert.match(loginOk, /Sign in through the official GitHub Copilot CLI/);
  assert.match(loginOk, /DRIVER_OK/);
  const loginExit = await run('cp-login-exit', { PATH: onPath(binCopilotFail) });
  assert.match(loginExit, /DRIVER_ERR Copilot login did not complete/);
  const loginMissing = await run('cp-login-missing', { PATH: binEmpty });
  assert.match(loginMissing, /DRIVER_ERR Install the official GitHub Copilot CLI and run copilot login: https:\/\/docs\.github\.com\/copilot\/how-tos\/copilot-cli/);
  const win32 = await run('cp-login-win32');
  assert.match(win32, /DRIVER_ERR Run copilot login in your terminal, then restart Sci-Agent with --copilot\./);
  const declined = await run('cp-login-no');
  assert.match(declined, /DRIVER_ERR Cancelled/);
});

test('launchCopilot retries after the official login and validates the catalog', async () => {
  const prompt = await run('cp-launch-prompt', { PATH: plainPath });
  assert.match(prompt, /DRIVER_ERR Copilot account mode is interactive only/);
  const otherError = await run('cp-launch-othererror', { FAKE_COPILOT: 'fail-start' });
  assert.match(otherError, /DRIVER_ERR fake copilot start failure/);
  const unauth = await run('cp-launch-unauth', { FAKE_COPILOT: 'unauth', PATH: onPath(binMain) });
  assert.match(unauth, /Sign in through the official GitHub Copilot CLI/);
  assert.match(unauth, /GitHub Copilot: octocat — requests use this account.s eligible Copilot usage/);
  assert.match(unauth, /STARTREPL .*"kind":"copilot-plan","model":"cp-model-a","label":"GitHub Copilot: octocat"/);
  const cancelled = await run('cp-launch-cancel');
  assert.match(cancelled, /DRIVER_ERR Cancelled/);
  const noModels = await run('cp-launch-nomodels', { FAKE_COPILOT_MODELS: 'none' });
  assert.match(noModels, /DRIVER_ERR No catalog entries explicitly attributed to Copilot; unattributed\/BYOK models are excluded\./);
  const badModel = await run('cp-launch-badmodel');
  assert.match(badModel, /DRIVER_ERR Invalid model selection/);
});

test('providerMenu dispatches every provider branch', async () => {
  const chatgpt = await run('menu-chatgpt');
  assert.match(chatgpt, /STARTREPL .*"chatgpt":\{"model":"plan-model-a"/);
  const copilot = await run('menu-copilot');
  assert.match(copilot, /STARTREPL .*"kind":"copilot-plan"/);
  const openrouter = await run('menu-openrouter');
  assert.match(openrouter, /STARTREPL .*"kind":"openrouter-account"/);
  const repl = await run('menu-repl');
  assert.match(repl, /STARTREPL \{"argv":\["--demo"\],"connection":null,"chatgpt":null\}/);
  const claude = await run('menu-claude', { PATH: onPath(binMain) });
  assert.match(claude, /FAKE_CLAUDE_RAN \[\]/);
  const gemini = await run('menu-gemini', { PATH: onPath(binMain) });
  assert.match(gemini, /Connected native ACP agent: antigravity/);
  const local = await run('menu-local');
  assert.match(local, /DRIVER_ERR Local model server unavailable or timed out: http:\/\/127\.0\.0\.1:1\/v1 Install Ollama from https:\/\/ollama\.com/);
  const invalid = await run('menu-invalid');
  assert.match(invalid, /DRIVER_ERR Invalid provider selection/);
});

test('the bin rejects conflicting provider flags through its top-level handler', () => {
  const r = spawnSync(process.execPath, [binPath, '--chatgpt', '--claude'], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, PATH: plainPath },
  });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'Error: Select only one provider');
  assert.equal(r.stdout, '');
});

test('the bin dispatches every provider flag through its real entry point', () => {
  const binHome = mkdtempSync(path.join(root, 'home-bin-'));
  const env = { ...process.env, HOME: binHome, USERPROFILE: binHome, PATH: plainPath };
  const runBin = (args, opts = {}) => spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...env, ...(opts.env ?? {}) },
    input: opts.input,
  });
  const version = runBin(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^Sci-Agent v\d+\.\d+\.\d+$/m);
  const help = runBin(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /sci-agent --provider-menu/);
  const local = runBin(['local']);
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /sci-agent local models\|status --local <runtime>/);
  const claudeAuth = runBin(['auth', 'claude', 'usage']);
  assert.equal(claudeAuth.status, 0, claudeAuth.stderr);
  assert.match(claudeAuth.stdout, /https:\/\/claude\.ai\/settings\/usage/);
  const routerAuth = runBin(['auth', 'openrouter', 'usage']);
  assert.equal(routerAuth.status, 0, routerAuth.stderr);
  assert.match(routerAuth.stdout, /https:\/\/openrouter\.ai\/activity/);
  const copilotAuth = runBin(['auth', 'copilot', 'usage']);
  assert.equal(copilotAuth.status, 0, copilotAuth.stderr);
  assert.match(copilotAuth.stdout, /https:\/\/github\.com\/settings\/copilot/);
  const authHelp = runBin(['auth']);
  assert.equal(authHelp.status, 0, authHelp.stderr);
  assert.match(authHelp.stdout, /sci-agent auth login \| status \| switch \| models \| logout \| usage/);
  const localLaunch = runBin(['--local', 'custom', '--local-url', 'http://127.0.0.1:1/v1', '--local-model', 'x']);
  assert.equal(localLaunch.status, 1);
  assert.match(localLaunch.stderr, /Error: Local model server unavailable or timed out: http:\/\/127\.0\.0\.1:1\/v1/);
  for (const flag of ['--claude', '--gemini']) {
    const r = runBin([flag]);
    assert.equal(r.status, 1, flag);
    assert.match(r.stderr, /Native agent sessions require an interactive terminal/);
  }
  const openrouter = runBin(['--openrouter']);
  assert.equal(openrouter.status, 1);
  assert.match(openrouter.stderr, /Account commands require an interactive local terminal/);
  const copilot = runBin(['--copilot']);
  assert.equal(copilot.status, 1);
  assert.match(copilot.stderr, /Optional Microsoft Copilot SDK unavailable/);
  const menu = runBin(['--provider-menu']);
  assert.equal(menu.status, 1);
  assert.match(menu.stderr, /Account commands require an interactive local terminal/);
  const chatgpt = runBin(['--chatgpt']);
  assert.equal(chatgpt.status, 1);
  assert.match(chatgpt.stderr, /Account commands require an interactive local terminal/);
  // Default branch: an interactive REPL session on a mock model, fed by pipe.
  const workspace = mkdtempSync(path.join(root, 'repl-'));
  writeFileSync(path.join(workspace, 'sci-agent.config.json'), JSON.stringify({ model: { provider: 'mock' }, skills: { sources: [] } }));
  const repl = runBin(['--workspace', workspace], { input: '/exit\n', env: { SCI_AGENT_MOCK: JSON.stringify(['ok']) } });
  assert.equal(repl.status, 0, repl.stderr);
});

test('CopilotProvider validates the bridge, cancels cleanly and disables SDK features', async () => {
  const config = copilotSessionConfig({ model: 'fixture', system: 'test', workspace: '/tmp/fixture' });
  assert.deepEqual(config.tools.availableTools, []);
  assert.equal(config.enableConfigDiscovery, false);
  assert.equal(config.skills.enabled, false);
  assert.equal((await config.permissions.onRequest()).kind, 'denied-by-rules');
  assert.throws(() => new CopilotProvider({}), /Copilot client, selected model and user account required/);
  assert.equal(parseCopilotReply('answer', []).content, 'answer');
  assert.throws(() => parseCopilotReply(42, []), /Invalid Copilot output/);
  assert.throws(() => parseCopilotReply('x'.repeat(2 * 1024 * 1024 + 1), []), /Invalid Copilot output/);
  assert.throws(() => parseCopilotReply('nope', [{ name: 'list_dir' }]), /required Sci-Agent JSON response/);
  assert.throws(() => parseCopilotReply('{"content":"c"}', [{ name: 'list_dir' }]), /Invalid Copilot bridge response/);
  assert.throws(() => parseCopilotReply('{"content":"","toolCalls":[{"name":"shell","arguments":{}}]}', [{ name: 'list_dir' }]), /invalid or unavailable Sci-Agent tool/);
  assert.throws(() => parseCopilotReply('{"content":"","toolCalls":[{"name":"list_dir","arguments":[]}]}', [{ name: 'list_dir' }]), /invalid or unavailable Sci-Agent tool/);
  assert.throws(() => parseCopilotReply('{"content":"done","toolCalls":[{"name":"list_dir","arguments":{}}]}', [{ name: 'list_dir' }]), /mixed a final response with tool requests/);

  const lifecycle = [];
  let account = { isAuthenticated: true, authType: 'user', login: 'fixture' };
  let reply = '{"content":"","toolCalls":[{"name":"list_dir","arguments":{"path":"."}}]}';
  let toolRequests;
  let onSend;
  const client = {
    getAuthStatus: async () => account,
    createSession: async (sessionConfig) => {
      assert.equal(sessionConfig.model, 'm');
      return {
        sessionId: 's',
        sendAndWait: async ({ prompt }) => {
          assert.ok(JSON.parse(prompt).transcript);
          if (onSend) await onSend();
          return { data: { content: reply, toolRequests } };
        },
        disconnect: async () => lifecycle.push('disconnect'),
        abort: async () => {},
      };
    },
    deleteSession: async (id) => { assert.equal(id, 's'); lifecycle.push('delete'); },
  };
  const provider = new CopilotProvider({ client, model: 'm', workspace: '/tmp/fixture', account });
  const bridged = await provider.chat({ messages: [{ role: 'user', content: 'list' }], tools: [{ name: 'list_dir' }] });
  assert.equal(bridged.toolCalls[0].name, 'list_dir');
  assert.deepEqual(lifecycle, ['disconnect', 'delete']);
  reply = 'plain answer';
  const plain = await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(plain.content, 'plain answer');
  reply = 'x';
  toolRequests = [{ name: 'builtin' }];
  await assert.rejects(provider.chat({ messages: [] }), /Unexpected native Copilot tool request/);
  toolRequests = undefined;
  reply = 'not json';
  await assert.rejects(provider.chat({ messages: [], tools: [{ name: 'list_dir' }] }), /required Sci-Agent JSON response/);
  reply = 'ok';
  account = { isAuthenticated: true, authType: 'user', login: 'other' };
  await assert.rejects(provider.chat({ messages: [] }), /account changed/);
  account = { isAuthenticated: true, authType: 'user', login: 'fixture' };
  const controller = new AbortController();
  onSend = async () => { controller.abort(); };
  await assert.rejects(provider.chat({ messages: [], signal: controller.signal }), /Copilot request cancelled/);
  onSend = undefined;
  await assert.rejects(provider.chat({ messages: [], signal: AbortSignal.abort() }), /abort/i);
});
