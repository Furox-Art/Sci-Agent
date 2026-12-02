import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockProvider, ToolRegistry, runAgentLoop, scanClaims } from '@sci/core';
import { stats_calc } from '../packages/core/src/science/sci-data.js';

function baseMessages() {
  return [{ role: 'system', content: 'test' }, { role: 'user', content: 'do the task' }];
}

test('circular tool-call arguments are serialized as {} in the assistant history', async () => {
  const circular = { numbers: [1, 2, 3] };
  circular.self = circular;
  const provider = new MockProvider([{ toolCalls: [{ name: 'stats_calc', arguments: circular }] }, { content: 'Done.' }]);
  const registry = new ToolRegistry({ tools: [stats_calc], workspaceRoot: '.' });
  const messages = baseMessages();
  const result = await runAgentLoop({ provider, registry, messages, grounding: false, maxSteps: 4 });
  assert.equal(result.done, true);
  const assistant = messages.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(assistant.tool_calls[0].function.arguments, '{}');
});

test('declared CLAIM lines become qualitative claim candidates', () => {
  const claims = scanClaims('CLAIM: the model predicts cooling [E1]');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].kind, 'declared');
  assert.equal(claims[0].snippet, 'the model predicts cooling');
  assert.equal(scanClaims('CLAIM: [E1]').length, 0, 'an empty declared passage is ignored');
});

test('provider reasoning and info chunks are forwarded as events', async () => {
  const provider = {
    async chat({ onChunk }) {
      onChunk?.({ type: 'reasoning_delta', text: 'thinking…' });
      onChunk?.({ type: 'info', text: 'note' });
      return { content: 'ok', streamed: true };
    },
  };
  const registry = new ToolRegistry({ tools: [stats_calc], workspaceRoot: '.' });
  const events = [];
  const result = await runAgentLoop({ provider, registry, messages: baseMessages(), grounding: false, onEvent: (e) => events.push(e) });
  assert.equal(result.done, true);
  assert.ok(events.some((e) => e.type === 'reasoning_delta' && e.text === 'thinking…'));
  assert.ok(events.some((e) => e.type === 'info' && e.text === 'note'));
});

test('an invalid registry result becomes a clean tool error observation', async () => {
  const probe = { name: 'probe', description: 'probe tool', parameters: { type: 'object', properties: {} }, parallel: false };
  const registry = {
    cfg: undefined,
    workspaceRoot: '.',
    get: (name) => (name === 'probe' ? probe : undefined),
    schemas: () => [{ name: 'probe', description: 'probe tool', parameters: { type: 'object', properties: {} } }],
    invoke: async () => ({ ok: true }), // missing string output
  };
  const provider = new MockProvider([{ toolCalls: [{ name: 'probe', arguments: {} }] }, { content: 'Recovered.' }]);
  const messages = baseMessages();
  const result = await runAgentLoop({ provider, registry, messages, grounding: false, maxSteps: 4 });
  assert.equal(result.done, true);
  const toolMessage = messages.find((m) => m.role === 'tool');
  assert.match(toolMessage.content, /Tool returned an invalid result\./);
});

test('parallel batches count malformed calls and still execute valid ones', async () => {
  const provider = new MockProvider([
    {
      toolCalls: [
        { name: 'stats_calc', arguments: { _raw: '{bad json' } },
        { name: 'stats_calc', arguments: { numbers: [1, 2, 3] } },
        { name: 'stats_calc', arguments: { numbers: [4, 5, 6] } },
      ],
    },
    { content: 'Done.' },
  ]);
  const registry = new ToolRegistry({ tools: [stats_calc], workspaceRoot: '.' });
  const messages = baseMessages();
  const events = [];
  const result = await runAgentLoop({ provider, registry, messages, grounding: false, maxSteps: 4, onEvent: (e) => events.push(e) });
  assert.equal(result.done, true);
  const toolMessages = messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 3);
  assert.match(toolMessages[0].content, /arguments are not valid JSON/);
  assert.match(toolMessages[1].content, /data: n=3/);
  assert.equal(events.filter((e) => e.type === 'tool_result' && e.ok === false).length, 1);
});

test('lesson gate failure after the final answer blocks completion and removes the draft', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-lesson-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const registry = new ToolRegistry({ tools: [stats_calc], workspaceRoot: root, cfg: { agent: { lessonGate: { enabled: true } } } });

  // Insert an unverified project-scoped lesson only when the model is called,
  // i.e. after the initial preflight check has already passed.
  const provider = {
    async chat() {
      const dir = path.join(root, '.sci-agent-research', 'lessons');
      await fs.mkdir(dir, { recursive: true });
      const event = {
        v: 1, kind: 'lesson', at: new Date().toISOString(), id: 'a'.repeat(64), signature: 'sig',
        scope: { kind: 'project', value: 'sci-agent' }, trigger: 'self_audit', category: 'unverified_claim',
        expected: 'expected rule', actual: 'observed issue', evidence: '', keywords: [],
      };
      await fs.writeFile(path.join(dir, 'events.jsonl'), JSON.stringify(event) + '\n');
      return { content: 'Deterministic answer without numeric claims.', streamed: false };
    },
  };
  const messages = baseMessages();
  const events = [];
  const result = await runAgentLoop({ provider, registry, messages, grounding: false, maxSteps: 3, onEvent: (e) => events.push(e) });
  assert.equal(result.done, false);
  assert.equal(result.lessonBlocked, true);
  assert.equal(result.steps, 1);
  assert.ok(events.some((e) => e.type === 'error' && e.reason === 'lesson_gate_blocked'));
  assert.ok(!messages.some((m) => m.role === 'assistant' && m.content.includes('Deterministic answer')), 'blocked draft must be removed');
});
