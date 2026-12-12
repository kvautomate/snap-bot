// SNAP — embeddings with a 3-tier provider chain:
//
//   1. Cloudflare Workers AI binding (env.AI) — free, no API key (deployed default)
//   2. Any OpenAI-compatible /embeddings endpoint from a provider you configure
//   3. Built-in deterministic hashing embedder — ALWAYS available, works fully
//      offline (localhost / Codespaces / zero keys). Weaker semantics: matches
//      by keyword overlap rather than true meaning. The dashboard shows which
//      backend produced an answer, so quality is never a surprise.
//
// Vectors are L2-normalized, quantized to int8 (4× smaller) and stored as
// base64 TEXT in D1 — cosine similarity stays exact on the quantized vectors
// because the true int8 norm is stored alongside (see retrieval.js).

import { fnv1a32, bytesToB64, b64ToBytes, fetchWithTimeout } from './util.js';

export const HASH_DIMS = 512;
export const WORKERS_AI_EMBED_MODEL = '@cf/baai/bge-small-en-v1.5';
export const EMBED_BATCH = 32;

// --- quantization + (de)serialization ---

export function quantize(floats) {
  let n = 0;
  for (let i = 0; i < floats.length; i++) n += floats[i] * floats[i];
  n = Math.sqrt(n) || 1;
  const q = new Int8Array(floats.length);
  for (let i = 0; i < floats.length; i++) {
    let x = Math.round((floats[i] / n) * 127);
    if (x > 127) x = 127;
    if (x < -127) x = -127;
    q[i] = x;
  }
  let qn = 0;
  for (let i = 0; i < q.length; i++) qn += q[i] * q[i];
  return { vec: q, norm: Math.sqrt(qn) };
}

export function packVector(q) {
  return bytesToB64(new Uint8Array(q.buffer, q.byteOffset, q.byteLength));
}

export function unpackVector(b64, dims) {
  const bytes = b64ToBytes(b64);
  if (dims && bytes.byteLength !== dims) throw new Error(`Vector dims mismatch: stored ${bytes.byteLength}, expected ${dims}`);
  return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// --- backend 3: deterministic offline hashing embedder ---

// Very light suffix stemmer: opens→open, costs→cost, breads→bread. English-
// only, deliberately crude — it measurably improves keyword overlap matching.
const STEM_RE = /(ies|ing|es|ed|s)$/;
function stem(t) {
  return t.length >= 4 ? t.replace(STEM_RE, '') : t;
}
const CJK_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;

export function hashEmbed(text, dims = HASH_DIMS) {
  const t = String(text).toLowerCase();
  const tokens = (t.match(/[\p{L}\p{N}]+/gu) || []).map(stem);
  const weights = new Map();
  const add = (term, w) => weights.set(term, (weights.get(term) || 0) + w);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.length >= 2) add(tok, 1);
    // Character shingles only for scripts without spaces (CJK) — for Latin
    // text they add noise instead of signal.
    if (tok.length >= 2 && tok.length <= 24 && CJK_RE.test(tok)) {
      for (let j = 0; j + 2 <= tok.length; j++) add(tok.slice(j, j + 2), 0.5);
    }
    if (i + 1 < tokens.length && tok.length >= 2 && tokens[i + 1].length >= 2) {
      add(tok + '_' + tokens[i + 1], 0.6); // adjacent-word bigram
    }
  }
  const f = new Float32Array(dims);
  for (const [term, w] of weights) {
    const h = fnv1a32(term);
    const idx = h % dims;
    const sign = (h >>> 31) & 1 ? -1 : 1;
    f[idx] += sign * w;
  }
  // L2-normalize so cosine similarity is well-defined everywhere.
  let n = 0;
  for (let i = 0; i < f.length; i++) n += f[i] * f[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < f.length; i++) f[i] /= n;
  return f;
}

// --- backend 2: OpenAI-compatible /embeddings ---

async function embedOpenAI(provider, model, texts) {
  const base = String(provider.base_url || '').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = 'Bearer ' + provider.apiKey;
  const r = await fetchWithTimeout(base + '/embeddings', {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, input: texts }),
  }, 30000);
  if (!r.ok) throw new Error(`Embeddings endpoint ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const arr = (j.data || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (arr.length !== texts.length) throw new Error('Embeddings endpoint returned wrong number of vectors');
  return arr.map((d) => Float32Array.from(d.embedding));
}

// --- backend 1: Cloudflare Workers AI ---

let aiProbeCache = { ok: null, until: 0 };

// model: bot.embedding_model when the bot explicitly chose "Workers AI only" —
// lets a bot pick a multilingual model like @cf/baai/bge-m3 (F15).
async function embedWorkersAI(env, texts, model) {
  if (aiProbeCache.ok === false && Date.now() < aiProbeCache.until) {
    throw new Error('Workers AI unavailable (previous probe failed)');
  }
  const out = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const res = await env.AI.run(model || WORKERS_AI_EMBED_MODEL, { text: batch });
    const data = res && res.data ? res.data : null;
    if (!data || data.length !== batch.length) throw new Error('Workers AI returned unexpected embedding shape');
    for (const row of data) out.push(Float32Array.from(row));
  }
  aiProbeCache = { ok: true, until: 0 };
  return out;
}

// --- main entry: never throws — always falls back to the offline embedder ---

// providerRow: optional providers-table row {kind, base_url, model, api_key_enc_raw}
//   (api_key_enc_raw = decrypted key; caller resolves it via auth.decryptSecret)
// bot.embedding_provider: 'auto' | 'hash' | '<provider-id>'
// bot.embedding_model:    model name for OpenAI-compatible embeddings (optional)
export async function embedTexts(env, bot, texts, providerRow) {
  const pref = bot.embedding_provider || 'auto';
  const dimsOut = () => ({ backend: 'hash', dims: HASH_DIMS, items: null });

  // 1) explicit OpenAI-compatible provider with an embedding model
  if (providerRow && providerRow.kind === 'openai') {
    const model = bot.embedding_model || providerRow.embedding_model;
    if (model) {
      try {
        const vecs = await embedOpenAI(providerRow, model, texts);
        return { backend: `openai:${providerRow.label}`, dims: vecs[0].length, floats: vecs };
      } catch { /* fall through */ }
    }
  }

  // 2) Workers AI (auto mode, or explicitly chosen)
  if (env.AI && (pref === 'auto' || pref === 'workers-ai' || (providerRow && providerRow.kind === 'workers-ai'))) {
    try {
      // Explicit "Workers AI only" + a model name → honor the bot's choice
      // (e.g. @cf/baai/bge-m3 for multilingual content). 'auto' keeps the
      // default model so a provider embedding_model never leaks into Workers AI.
      const model = pref === 'workers-ai' && bot.embedding_model ? bot.embedding_model : WORKERS_AI_EMBED_MODEL;
      const vecs = await embedWorkersAI(env, texts, model);
      return { backend: 'workers-ai', dims: vecs[0].length, floats: vecs };
    } catch {
      aiProbeCache = { ok: false, until: Date.now() + 10 * 60 * 1000 };
    }
  }

  // 3) offline hashing embedder — always succeeds
  return { backend: 'hash', dims: HASH_DIMS, floats: texts.map((t) => hashEmbed(t)) };
}

// Convenience: embed one text and return packed + quantized form.
export async function embedOne(env, bot, text, providerRow) {
  const r = await embedTexts(env, bot, [text], providerRow);
  const q = quantize(r.floats[0]);
  return { backend: r.backend, dims: r.dims, vecB64: packVector(q.vec), norm: q.norm, vec: q.vec };
}

// Embed a batch and return packed rows (used by ingest and reindex).
export async function embedMany(env, bot, texts, providerRow) {
  const r = await embedTexts(env, bot, texts, providerRow);
  return {
    backend: r.backend,
    dims: r.dims,
    items: r.floats.map((f) => {
      const q = quantize(f);
      return { vecB64: packVector(q.vec), norm: q.norm, dims: r.dims };
    }),
  };
}
