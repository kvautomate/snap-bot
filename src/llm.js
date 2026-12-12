// SNAP — LLM layer. Speaks two dialects:
//   kind 'workers-ai' : the built-in Cloudflare Workers AI binding (no key)
//   kind 'openai'     : ANY OpenAI-compatible chat endpoint via base_url
//                       (OpenAI, Gemini, OpenRouter, Groq, Mistral, DeepSeek,
//                        xAI, Ollama/local, …) — verified compatible endpoints
//                       are listed in SPEC.md §LLM.

import { fetchWithTimeout, httpError } from './util.js';

export const WORKERS_AI_DEFAULT_CHAT = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Friendly explanation instead of a raw TypeError when the Workers AI binding
// is absent (local `wrangler dev` runs without it by design).
const NO_AI_MSG = 'Workers AI is only available on a deployed Worker. For local L3, '
  + 'add a free provider (Groq / Gemini / OpenRouter) under "LLM Providers" — or deploy with npm run deploy.';

// providers: array of provider rows (already decrypted where relevant).
// Returns the row the bot should use, or null when none is configured.
export function resolveProvider(providers, bot) {
  const usable = (p) => p && p.enabled;
  if (bot && bot.llm_provider_id) {
    const p = providers.find((x) => x.id === bot.llm_provider_id);
    if (p && usable(p)) return p;
    return null; // explicit selection that no longer exists/disabled → no LLM
  }
  return providers.find((p) => p.is_default && usable(p)) || null;
}

function buildBody(provider, params) {
  return {
    model: provider.model,
    messages: params.messages,
    max_tokens: params.maxTokens ?? 400,
    temperature: params.temperature ?? 0.2,
  };
}

// Non-streaming completion. Returns { text, latencyMs }.
export async function chatOnce(env, provider, params) {
  const started = Date.now();
  let text = '';
  if (provider.kind === 'workers-ai') {
    if (!env.AI) httpError(400, NO_AI_MSG);
    const res = await env.AI.run(provider.model, {
      messages: params.messages,
      max_tokens: params.maxTokens ?? 400,
      temperature: params.temperature ?? 0.2,
    });
    text = (res && res.response) || '';
  } else {
    const base = String(provider.base_url || '').replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers.Authorization = 'Bearer ' + provider.apiKey;
    const r = await fetchWithTimeout(base + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(buildBody(provider, params)),
    }, 60000);
    if (!r.ok) {
      const detail = (await r.text()).slice(0, 300);
      throw new Error(`LLM endpoint ${r.status}: ${detail}`);
    }
    const j = await r.json();
    text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  }
  return { text, latencyMs: Date.now() - started };
}

// Streaming completion as an async generator of token strings.
export async function* streamTokens(env, provider, params) {
  if (provider.kind === 'workers-ai') {
    if (!env.AI) httpError(400, NO_AI_MSG);
    const res = await env.AI.run(provider.model, {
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

  const base = String(provider.base_url || '').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = 'Bearer ' + provider.apiKey;
  const body = { ...buildBody(provider, params), stream: true };
  const r = await fetch(base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 300);
    throw new Error(`LLM endpoint ${r.status}: ${detail}`);
  }
  for await (const data of sseData(r.body)) {
    if (data === '[DONE]') return;
    try {
      const j = JSON.parse(data);
      const t = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
      if (typeof t === 'string' && t) yield t;
    } catch { /* ignore */ }
  }
}

// Shared SSE line parser: yields the payload after "data: " for every event.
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
