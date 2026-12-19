// SNAP v2 — LLM provider layer. Speaks three dialects:
//   kind 'workers-ai' : the built-in Cloudflare Workers AI binding (no key)
//   kind 'openai'     : ANY OpenAI-compatible chat endpoint via base_url
//                       (OpenAI, Gemini via its compat endpoint, Groq,
//                        OpenRouter, DeepSeek, xAI, Mistral, Ollama, …)
//   kind 'anthropic'  : Claude via /v1/messages (its own dialect)
//
// v2 additions over v1: tool-calling (function-calling) support for the DB
// tools loop, and streaming for every dialect.

import { fetchWithTimeout, httpError } from './util.js';

export const WORKERS_AI_DEFAULT_CHAT = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

const NO_AI_MSG = 'Workers AI is only available on a deployed Worker. '
  + 'Add a provider key (Groq / Gemini / OpenRouter / OpenAI / Anthropic) under Settings → Providers, or deploy.';

// providers: array of provider rows (already decrypted where relevant).
export function resolveProvider(providers, bot) {
  const usable = (p) => p && p.enabled;
  if (bot && bot.llm_provider_id) {
    const p = providers.find((x) => x.id === bot.llm_provider_id);
    if (p && usable(p)) return p;
    return null;
  }
  return providers.find((p) => p.is_default && usable(p)) || null;
}

function buildBody(provider, params) {
  return {
    model: params.model || provider.model,
    messages: params.messages,
    max_tokens: params.maxTokens ?? 400,
    temperature: params.temperature ?? 0.2,
  };
}

// Normalize tool definitions into the OpenAI dialect; other dialects are
// translated inside their chat functions.
function openaiTools(tools) {
  if (!tools || !tools.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {}, required: [] },
    },
  }));
}

// Non-streaming completion. Returns { text, latencyMs, toolCalls? }.
// toolCalls: [{ id, name, arguments(json-string) }] when the model requested tools.
export async function chatOnce(env, provider, params) {
  const started = Date.now();
  let text = '';
  let toolCalls = null;

  if (provider.kind === 'workers-ai') {
    if (!env.AI) httpError(400, NO_AI_MSG);
    const req = {
      messages: params.messages,
      max_tokens: params.maxTokens ?? 400,
      temperature: params.temperature ?? 0.2,
    };
    if (params.tools && params.tools.length) {
      req.tools = params.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } },
      }));
    }
    const res = await env.AI.run(params.model || provider.model, req);
    text = (res && res.response) || '';
    if (res && Array.isArray(res.tool_calls)) {
      toolCalls = res.tool_calls.map((tc, i) => ({
        id: tc.id || 'call_' + i,
        name: (tc.function && tc.function.name) || tc.name,
        arguments: (tc.function && tc.function.arguments) || tc.arguments || '{}',
      }));
    }
  } else if (provider.kind === 'anthropic') {
    const base = String(provider.base_url || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey || '',
      'anthropic-version': '2023-06-01',
    };
    const system = (params.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const rest = (params.messages || []).filter((m) => m.role !== 'system');
    const body = {
      model: params.model || provider.model,
      system: system || undefined,
      messages: rest,
      max_tokens: params.maxTokens ?? 400,
      temperature: params.temperature ?? 0.2,
    };
    if (params.tools && params.tools.length) {
      body.tools = params.tools.map((t) => ({
        name: t.name,
        description: t.description || '',
        input_schema: t.parameters || { type: 'object', properties: {}, required: [] },
      }));
    }
    const r = await fetchWithTimeout(base + '/messages', {
      method: 'POST', headers, body: JSON.stringify(body),
    }, 60000);
    if (!r.ok) throw new Error(`Anthropic endpoint ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const j = await r.json();
    const blocks = (j.content || []);
    const textBlocks = blocks.filter((b) => b.type === 'text').map((b) => b.text);
    text = textBlocks.join('');
    const toolBlocks = blocks.filter((b) => b.type === 'tool_use');
    if (toolBlocks.length) {
      toolCalls = toolBlocks.map((b) => ({ id: b.id, name: b.name, arguments: JSON.stringify(b.input || {}) }));
    }
  } else { // openai-compatible
    const base = String(provider.base_url || '').replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers.Authorization = 'Bearer ' + provider.apiKey;
    const body = buildBody(provider, params);
    const tools = openaiTools(params.tools);
    if (tools) body.tools = tools;
    const r = await fetchWithTimeout(base + '/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(body),
    }, 60000);
    if (!r.ok) throw new Error(`LLM endpoint ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const j = await r.json();
    const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
    text = msg.content || '';
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      toolCalls = msg.tool_calls.map((tc, i) => ({
        id: tc.id || 'call_' + i,
        name: (tc.function && tc.function.name) || tc.name,
        arguments: (tc.function && tc.function.arguments) || '{}',
      }));
    }
  }
  return { text, latencyMs: Date.now() - started, toolCalls };
}

// Streaming completion as an async generator of token strings (no tools).
export async function* streamTokens(env, provider, params) {
  if (provider.kind === 'workers-ai') {
    if (!env.AI) httpError(400, NO_AI_MSG);
    const res = await env.AI.run(params.model || provider.model, {
      messages: params.messages,
      max_tokens: params.maxTokens ?? 400,
      temperature: params.temperature ?? 0.2,
      stream: true,
    });
    for await (const data of sseData(res)) {
      if (data === '[DONE]') return;
      try {
        const j = JSON.parse(data);
        if (typeof j.response === 'string') yield j.response;
      } catch { /* ignore malformed keepalives */ }
    }
    return;
  }

  if (provider.kind === 'anthropic') {
    const base = String(provider.base_url || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey || '',
      'anthropic-version': '2023-06-01',
    };
    const system = (params.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const rest = (params.messages || []).filter((m) => m.role !== 'system');
    const r = await fetch(base + '/messages', {
      method: 'POST', headers,
      body: JSON.stringify({
        model: params.model || provider.model,
        system: system || undefined,
        messages: rest,
        max_tokens: params.maxTokens ?? 400,
        temperature: params.temperature ?? 0.2,
        stream: true,
      }),
    });
    if (!r.ok) throw new Error(`Anthropic endpoint ${r.status}: ${(await r.text()).slice(0, 300)}`);
    for await (const data of sseData(r.body)) {
      try {
        const j = JSON.parse(data);
        if (j.type === 'content_block_delta' && j.delta && typeof j.delta.text === 'string') yield j.delta.text;
      } catch { /* ignore */ }
    }
    return;
  }

  const base = String(provider.base_url || '').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = 'Bearer ' + provider.apiKey;
  const body = { ...buildBody(provider, params), stream: true };
  const r = await fetch(base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`LLM endpoint ${r.status}: ${(await r.text()).slice(0, 300)}`);
  for await (const data of sseData(r.body)) {
    if (data === '[DONE]') return;
    try {
      const j = JSON.parse(data);
      const t = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
      if (typeof t === 'string' && t) yield t;
    } catch { /* ignore */ }
  }
}

async function* sseData(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

// Provider connectivity test from the dashboard (1-token ping).
export async function testProvider(env, provider) {
  const started = Date.now();
  const out = await chatOnce(env, provider, {
    messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
    maxTokens: 10,
  });
  return { ok: true, latencyMs: Date.now() - started, sample: String(out.text).trim().slice(0, 80) };
}

export async function testWorkersAI(env) {
  if (!env.AI) httpError(400, NO_AI_MSG);
  const started = Date.now();
  const res = await env.AI.run(WORKERS_AI_DEFAULT_CHAT, {
    messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
    max_tokens: 10,
  });
  return { ok: true, latencyMs: Date.now() - started, sample: String((res && res.response) || '').trim().slice(0, 80) };
}

// The provider dialect registry shown in the dashboard.
export const PROVIDER_KINDS = {
  'workers-ai': { label: 'Cloudflare Workers AI (built-in, no key)', needsKey: false, baseUrl: '' },
  openai: { label: 'OpenAI-compatible (OpenAI, Gemini, Groq, OpenRouter, DeepSeek, …)', needsKey: true, baseUrl: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic (Claude)', needsKey: true, baseUrl: 'https://api.anthropic.com/v1' },
};
