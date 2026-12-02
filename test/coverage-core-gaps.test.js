import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createProvider, loadConfig, OpenAICompatProvider, MockProvider, fetchSkill,
  ChatGPTAuth, ChatGPTPlanProvider, OpenRouterAuth, propagateUncertainty,
} from '@sci/core';
import { responsesInput } from '../packages/core/src/auth/chatgpt-provider.js';
import { vaultPath } from '../packages/core/src/auth/vault.js';
import { molar_mass } from '../packages/core/src/science/sci-chem.js';
import { stats_calc, matrix_ops } from '../packages/core/src/science/sci-data.js';
import { math_eval } from '../packages/core/src/science/sci-extra.js';
import { ResearchState, research_hypothesis } from '../packages/core/src/science/research-state.js';
import { researchTools } from '../packages/core/src/science/research-tools.js';

function sseResponse(lines) {
  return new Response(lines.map((l) => `data: ${l}\n\n`).join(''), { status: 200 });
}

test('createProvider falls back to the default mock script when SCI_AGENT_MOCK is invalid JSON', () => {
  const prev = process.env.SCI_AGENT_MOCK;
  process.env.SCI_AGENT_MOCK = '{not valid json';
  try {
    const p = createProvider({ provider: 'mock' });
    assert.ok(p instanceof MockProvider);
    assert.equal(p.script.length, 2, 'default script must be used');
  } finally {
    if (prev === undefined) delete process.env.SCI_AGENT_MOCK;
    else process.env.SCI_AGENT_MOCK = prev;
  }
});

test('loadConfig rejects an unreadable/invalid config file with a clear message', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-cfg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'sci-agent.config.json'), '{broken');
  assert.throws(() => loadConfig(dir), /Could not read config file/);
});

test('OpenAICompatProvider maps unparseable tool arguments to the _raw sentinel', async () => {
  const provider = new OpenAICompatProvider({
    baseUrl: 'http://unit.invalid/v1', name: 'm', stream: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '', tool_calls: [{ id: 't1', function: { name: 'f', arguments: '{bad' } }] } }] }),
    }),
  });
  const res = await provider.chat({ messages: [] });
  assert.deepEqual(res.toolCalls[0].arguments, { _raw: '{bad' });
});

test('OpenAICompatProvider SSE: invalid JSON lines are skipped, reasoning deltas emitted', async () => {
  const provider = new OpenAICompatProvider({
    baseUrl: 'http://unit.invalid/v1', name: 'm', stream: true,
    fetchImpl: async () => sseResponse([
      JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking ' } }] }),
      'this is not json',
      JSON.stringify({ choices: [{ delta: { content: 'answer' } }] }),
      '[DONE]',
    ]),
  });
  const events = [];
  const res = await provider.chat({ messages: [], onChunk: (e) => events.push(e) });
  assert.equal(res.content, 'answer');
  assert.equal(res.reasoning, 'thinking ');
  assert.ok(events.some((e) => e.type === 'reasoning_delta' && e.text === 'thinking '));
});

test('fetchSkill accepts a valid SKILL.md and rejects HTTP errors / missing names', async () => {
  const ok = await fetchSkill('github:owner/repo', async (url) => {
    assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/owner\/repo\/HEAD\/SKILL\.md$/);
    return { ok: true, text: async () => '---\nname: Demo Skill\ndescription: demo\n---\nBody text' };
  });
  assert.deepEqual({ name: ok.name, description: ok.description, body: ok.body }, { name: 'Demo Skill', description: 'demo', body: 'Body text' });
  await assert.rejects(fetchSkill('github:owner/repo', async () => ({ ok: false, status: 404 })), /Could not fetch SKILL\.md \(404\)/);
  await assert.rejects(fetchSkill('github:owner/repo', async () => ({ ok: true, text: async () => 'no front matter' })), /Could not parse SKILL\.md/);
});

test('vaultPath points at the user home credential store', () => {
  assert.equal(vaultPath(), path.join(os.homedir(), '.sci-agent-auth'));
});

test('OpenRouter provider sends inference through the guarded OpenRouter endpoint', async () => {
  const vault = { state: { openrouter: { key: 'sk-or-test' } }, save: async () => {} };
  const calls = [];
  const auth = new OpenRouterAuth(vault, {
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })]);
    },
  });
  const out = await auth.provider('vendor/model').chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out.content, 'Hello');
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].opts.headers['HTTP-Referer'], 'https://github.com/Furox-Art/Sci-Agent');
  assert.equal(calls[0].opts.headers['X-Title'], 'Sci-Agent');
});

test('ChatGPTAuth.select activates a validated profile and rejects unknown ids', async () => {
  const vault = { state: { profiles: [{ id: 'p1', subject: 'sub-1', label: 'Main', email: 'a@b.c' }], active: null }, save: async () => {} };
  const auth = new ChatGPTAuth(vault);
  const p = await auth.select('p1');
  assert.equal(p.id, 'p1');
  assert.equal(vault.state.active, 'p1');
  await assert.rejects(auth.select('nope'), /Unknown validated ChatGPT profile/);
});

test('responsesInput rejects malformed history function calls', () => {
  assert.throws(
    () => responsesInput([{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'f' } }] }]),
    /Malformed history function call/,
  );
});

test('ChatGPTPlanProvider: refusal content, reasoning passthrough and unknown items', async () => {
  const sse = (output) => new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
  const refusal = new ChatGPTPlanProvider({
    auth: { api: async () => sse([{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot help.' }] }]) },
    model: 'gpt-x',
  });
  const refusalOut = await refusal.chat({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(refusalOut.content, 'Cannot help.');

  const reasoning = new ChatGPTPlanProvider({
    auth: { api: async () => sse([{ type: 'reasoning', id: 'r1', encrypted_content: 'opaque' }]) },
    model: 'gpt-x',
  });
  const reasoningOut = await reasoning.chat({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(reasoningOut.content, '');

  const unknown = new ChatGPTPlanProvider({
    auth: { api: async () => sse([{ type: 'computer_call' }]) },
    model: 'gpt-x',
  });
  await assert.rejects(unknown.chat({ messages: [{ role: 'user', content: 'q' }] }), /Unsupported ChatGPT response item: computer_call/);

  const unsupportedPart = new ChatGPTPlanProvider({
    auth: { api: async () => sse([{ type: 'message', role: 'assistant', content: [{ type: 'input_image', image_url: 'x' }] }]) },
    model: 'gpt-x',
  });
  await assert.rejects(unsupportedPart.chat({ messages: [{ role: 'user', content: 'q' }] }), /Unsupported ChatGPT message content/);
});

test('propagateUncertainty rejects a symmetric correlation matrix that is not PSD', () => {
  assert.throws(
    () => propagateUncertainty({
      estimate: 1, unit: 'm', gradient: [1, 1, 1], standardUncertainties: [1, 1, 1],
      correlation: [[1, 1, 0], [1, 1, 1], [0, 1, 1]],
    }),
    /not positive semidefinite/,
  );
});

test('molar_mass input validation covers numeric, parenthesis, case and hydrate errors', async () => {
  const cases = [
    ['C0', /Invalid numeric value/],
    ['H2O)', /Unbalanced parenthesis: unmatched '\)'/],
    ['()', /Empty parenthesis group/],
    ['c6h12o6', /element symbols must start with an uppercase letter/],
    ['CuSO4·5', /missing\/empty formula part after separator/],
    ['C#', /Invalid character: '#'/],
  ];
  for (const [formula, re] of cases) {
    await assert.rejects(molar_mass.execute({ formula }), re, formula);
  }
});

test('stats_calc requires columns in CSV mode; matrix_ops validates size, square ops and unknown op', async () => {
  await assert.rejects(stats_calc.execute({ path: 'data.csv' }, { workspaceRoot: '.' }), /columns required/);
  await assert.rejects(matrix_ops.execute({ op: 'det', a: [Array.from({ length: 11 }, () => 1)] }), /size limit exceeded/);
  await assert.rejects(matrix_ops.execute({ op: 'det', a: [[1, 2], [3, 4], [5, 6]] }), /requires a square matrix/);
  await assert.rejects(matrix_ops.execute({ op: 'trace', a: [[1]] }), /unknown op: trace/);
});

test('math_eval reports an unexpected token as an invalid expression', async () => {
  await assert.rejects(math_eval.execute({ expression: '1+)' }), /unexpected token '\)'/);
});

test('includesLiteral advances past a failed word-boundary match to a later literal occurrence', () => {
  const state = new ResearchState();
  assert.equal(state.record('E1', 'math_eval', {}, { ok: true, output: 'fooXbar foo!' }), 'E1');
  const hit = state.evidence('E1', 'foo', 'declared');
  assert.ok(hit, 'second occurrence must match');
  assert.equal(state.evidence('E1', 'missing', 'declared'), null);
});

test('research_hypothesis execute handles assess, list and unknown actions', async () => {
  const calls = [];
  const research = {
    assess: (a) => { calls.push(a); return { status: 'supported_candidate' }; },
    snapshot: () => ({ hypotheses: [{ id: 'H1' }] }),
  };
  assert.equal(JSON.parse(await research_hypothesis.execute({ action: 'assess', id: 'H1' }, { research })).status, 'supported_candidate');
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(await research_hypothesis.execute({ action: 'list' }, { research })), [{ id: 'H1' }]);
  await assert.rejects(research_hypothesis.execute({ action: 'wat' }, { research }), /Unknown hypothesis action/);
  await assert.rejects(research_hypothesis.execute({ action: 'list' }, {}), /Research state unavailable outside agent run/);
});

const byName = (name) => researchTools.find((t) => t.name === name);

test('research_experiment truncates allocations above 100 entries with a preview notice', async () => {
  const participants = Array.from({ length: 101 }, (_, i) => `P${i}`);
  const recorded = [];
  const result = await byName('research_experiment').execute({
    arms: ['control', 'treatment'], participants, seed: 'seed-1', outcome: 'score',
    hypothesis: 'H', controls: 'C', analysisPlan: 'A',
  }, { research: { recordAnalysis: (name, args, res) => recorded.push(name) } });
  const preview = JSON.parse(result);
  assert.equal(preview.allocation.length, 100);
  assert.equal(preview.allocationPreview, true);
  assert.match(preview.notice, /only first 100 shown/);
  assert.equal(recorded[0], 'research_experiment');
});

test('research_memory save/search/get and invalid action work on a workspace', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-mem-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mem = byName('research_memory');
  const snapshot = { evidence: [], claims: [], hypotheses: [], reviews: [], consensus: [], analyses: [], rejectedClaims: [] };
  const saved = JSON.parse(await mem.execute({ action: 'save', label: 'snap' }, { workspaceRoot: dir, research: { snapshot: () => snapshot } }));
  assert.match(saved.id, /^[a-f0-9]{16,}$/);
  const found = JSON.parse(await mem.execute({ action: 'search', query: 'snap' }, { workspaceRoot: dir }));
  assert.ok(JSON.stringify(found).includes('snap'));
  const got = JSON.parse(await mem.execute({ action: 'get', id: saved.id }, { workspaceRoot: dir }));
  assert.equal(got.id, saved.id);
  await assert.rejects(mem.execute({ action: 'remove' }, { workspaceRoot: dir }), /Invalid memory action/);
});

test('research_semantic previews oversized results when extraction and judgments exceed 14k characters', async () => {
  const text = Array.from({ length: 12 }, (_, i) => `Sentence ${i + 1}.`).join(' ');
  const claims = Array.from({ length: 12 }, (_, i) => ({
    evidenceId: 'S1',
    quote: `Sentence ${i + 1}.`,
    proposition: `Proposition ${i} ` + 'p'.repeat(500),
    context: 'context ' + 'c'.repeat(300),
    modality: 'asserted',
  }));
  const pairs = [];
  for (let i = 1; i <= 12; i++) for (let j = i + 1; j <= 12; j++) pairs.push({ a: `C${i}`, b: `C${j}` });
  const provider = {
    model: 'fake-model',
    async chat({ messages }) {
      const system = messages[0].content;
      if (system.includes('Extract scientific assertions')) return { content: JSON.stringify({ claims }) };
      assert.ok(system.includes('Compare natural-language scientific assertions'));
      return { content: JSON.stringify({ pairs: pairs.map((p) => ({ ...p, relation: 'compatible', sameContext: true, rationale: 'r'.repeat(200) })) }) };
    },
  };
  const result = JSON.parse(await byName('research_semantic').execute({ texts: [{ label: 'src', text }] }, {
    provider,
    research: { snapshot: () => ({ evidence: [] }), recordAnalysis() {} },
    onEvent() {},
  }));
  assert.equal(result.claims.length, 12);
  assert.ok(result.claims[0].proposition.length <= 250);
  assert.equal(result.judgments.length, 10);
  assert.match(result.notice, /Preview/);
});
