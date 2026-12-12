// JSON.parse silently keeps the last duplicate key; tool arguments that
// repeat a key are therefore degraded to the _raw sentinel instead of
// executing a silently rewritten object. Assumes well-formed JSON (the
// caller only invokes this after JSON.parse succeeded).
function hasDuplicateJsonKeys(raw) {
  let dup = false;
  let i = 0;
  const skipWs = () => {
    while (i < raw.length && ' \t\r\n'.includes(raw[i])) i++;
  };
  const parseString = () => {
    let j = i + 1;
    while (j < raw.length) {
      if (raw[j] === '\\') j += 2;
      else if (raw[j] === '"') break;
      else j++;
    }
    const tok = raw.slice(i, j + 1);
    i = j + 1;
    try { return JSON.parse(tok); } catch { return tok; }
  };
  const MAX_DEPTH = 200;
  const skipValue = (depth = 0) => {
    if (depth > MAX_DEPTH) throw new Error('json too deeply nested');
    skipWs();
    const ch = raw[i];
    if (ch === '{') {
      i++;
      const keys = new Set();
      let first = true;
      for (;;) {
        skipWs();
        if (i >= raw.length) break;
        if (raw[i] === '}') {
          i++;
          break;
        }
        if (!first) i++;
        first = false;
        skipWs();
        const key = parseString();
        if (keys.has(key)) dup = true;
        keys.add(key);
        skipWs();
        i++;
        skipValue(depth + 1);
      }
    } else if (ch === '[') {
      i++;
      let first = true;
      for (;;) {
        skipWs();
        if (i >= raw.length) break;
        if (raw[i] === ']') {
          i++;
          break;
        }
        if (!first) i++;
        first = false;
        skipValue(depth + 1);
      }
    } else if (ch === '"') {
      parseString();
    } else {
      while (i < raw.length && !',[\\]}\t\r\n '.includes(raw[i])) i++;
    }
  };
  skipValue();
  return dup;
}

function parseArgs(raw) {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { _raw: String(raw) };
  }
  try {
    return hasDuplicateJsonKeys(String(raw)) ? { _raw: String(raw) } : parsed;
  } catch {
    return { _raw: String(raw) };
  }
}

// Trailing slashes are removed with an index scan instead of `/\/+$/`: that unanchored
// repetition makes the engine retry every start position, which is quadratic on long
// runs of slashes (js/polynomial-redos).
const MAX_STREAM_CHARS = 16_000_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;

const stripTrailingSlashes = (s) => {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end -= 1;
  return s.slice(0, end);
};

/**
 * Provider for OpenAI-compatible /chat/completions endpoints.
 * Supports OpenAI-compatible servers such as vLLM, Ollama, HF TGI and LM Studio.
 * Requests streaming by default; retries once without streaming if rejected.
 */
export class OpenAICompatProvider {
  // Configuration uses the name field; model is also accepted as an alias.
  constructor({ baseUrl, apiKey = '', model, name, temperature = 0.2, stream = true, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, fetchImpl = fetch } = {}) {
    if (!baseUrl) throw new Error('model.baseUrl required');
    if (!model && !name) throw new Error('model.name required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('model.timeoutMs must be a positive number');
    this.baseUrl = stripTrailingSlashes(String(baseUrl));
    this.apiKey = apiKey;
    this.model = model ?? name;
    this.temperature = temperature;
    this.stream = stream !== false;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async chat({ messages, tools = [], signal, onChunk } = {}) {
    const emit = (type, text) => {
      try {
        onChunk?.({ type, text });
      } catch {}
    };
    if (this.stream) {
      try {
        return await this.#request(messages, tools, signal, true, emit);
      } catch (e) {
        if (!e.fallback) throw e;
        emit('info', `Streaming failed (${String(e.message).slice(0, 120)}); retrying without streaming.`);
      }
    }
    return await this.#request(messages, tools, signal, false, emit);
  }

  async #request(messages, tools, signal, stream, emit) {
    const body = { model: this.model, temperature: this.temperature, messages };
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (stream) body.stream = true;

    const timeoutSignal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(this.timeoutMs) : undefined;
    const effectiveSignal = signal && timeoutSignal && AbortSignal.any
      ? AbortSignal.any([signal, timeoutSignal]) : (signal ?? timeoutSignal);
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: effectiveSignal,
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // TimeoutError (name + message) propagates unchanged: callers such
      // as the REPL /test branch key on e.name === 'TimeoutError'.
      throw e;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Model server returned ${res.status}: ${text.slice(0, 500)}`);
      err.fallback = stream; // a streaming attempt may be retried without streaming
      throw err;
    }

    if (!stream) {
      const data = await res.json();
      const msg = data?.choices?.[0]?.message;
      if (!msg) throw new Error(`Unexpected response format: ${JSON.stringify(data).slice(0, 300)}`);
      if (msg.tool_calls != null && !Array.isArray(msg.tool_calls)) {
        throw new Error('Unexpected response format: tool_calls is not an array');
      }
      return {
        content: msg.content ?? '',
        reasoning: msg.reasoning_content ?? null, // reasoning field used by models such as DeepSeek-R1
        toolCalls: (msg.tool_calls ?? []).map((tc, i) => ({
          id: tc.id ?? `call_${i}`,
          name: tc.function?.name,
          arguments: parseArgs(tc.function?.arguments),
        })),
        streamed: false,
      };
    }

    // SSE stream: accumulate chunks and emit deltas.
    let content = '';
    let reasoning = '';
    let emitted = false;
    const toolAcc = new Map();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const note = (type, text) => {
      emitted = true;
      emit(type, text);
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        const l = line.trim();
        if (!l.startsWith('data:')) continue;
        const payload = l.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }
        const delta = json?.choices?.[0]?.delta ?? {};
        if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) {
          throw new Error('Unexpected response format: tool_calls is not an array');
        }
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          if (reasoning.length > MAX_STREAM_CHARS) throw new Error('Model stream exceeded the size limit');
          note('reasoning_delta', delta.reasoning_content);
        }
        if (delta.content) {
          content += delta.content;
          if (content.length > MAX_STREAM_CHARS) throw new Error('Model stream exceeded the size limit');
          note('text_delta', delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          const cur = toolAcc.get(i) ?? { id: tc.id, name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) {
            cur.args += tc.function.arguments;
            if (cur.args.length > MAX_STREAM_CHARS) throw new Error('Model stream exceeded the size limit');
          }
          toolAcc.set(i, cur);
        }
      }
    }

    const toolCalls = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, t], idx) => ({ id: t.id ?? `call_${idx}`, name: t.name, arguments: parseArgs(t.args) }));
    return { content, reasoning: reasoning || null, toolCalls, streamed: emitted };
  }
}

const DEFAULT_MOCK_SCRIPT = [
  { toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }] },
  {
    content:
      '(Mock provider) Listed the workspace. Connect a real scientific model for model-generated responses.',
  },
];

/** Scripted mock provider for tests and interface previews; streams text by word. */
export class MockProvider {
  constructor(script) {
    this.script = Array.isArray(script) && script.length ? [...script] : [...DEFAULT_MOCK_SCRIPT];
    this.calls = [];
  }

  async chat({ messages, tools, onChunk } = {}) {
    this.calls.push({ messages, tools });
    const next = this.script.shift();
    if (!next) return this.#finish('(Mock provider) Script completed.', [], onChunk);
    if (typeof next === 'string') return this.#finish(next, [], onChunk);
    const toolCalls = (next.toolCalls ?? []).map((tc, i) => ({
      id: tc.id ?? `mock_${i}`,
      name: tc.name,
      arguments: tc.arguments ?? {},
    }));
    return this.#finish(next.content ?? '', toolCalls, onChunk);
  }

  #finish(content, toolCalls, onChunk) {
    let emitted = false;
    if (onChunk && content) {
      for (const piece of content.split(/(?<=\s)/)) {
        try {
          onChunk({ type: 'text_delta', text: piece });
          emitted = true;
        } catch {}
      }
    }
    return { content, reasoning: null, toolCalls, streamed: emitted };
  }
}
