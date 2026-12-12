// SNAP — vector retrieval over D1-stored int8-quantized embeddings.
// Cosine similarity is computed exactly on the quantized vectors because the
// true int8 norm is stored with each vector (norm = sqrt(Σ q_i²)).

import { b64ToBytes, contentTokens } from './util.js';

export function asInt8(b64, dims) {
  const bytes = b64ToBytes(b64);
  if (dims && bytes.byteLength !== dims) {
    throw new Error(`Dimension mismatch: stored vector has ${bytes.byteLength} dims, expected ${dims}. Re-index this bot's knowledge (Knowledge page → Reindex).`);
  }
  return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function dotInt8(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

export function cosine(queryVec, queryNorm, candVec, candNorm) {
  if (!candNorm) return 0;
  return dotInt8(queryVec, candVec) / (queryNorm * candNorm);
}

// rows: [{vec, norm, ...extra}]; returns [{row, score}] sorted desc, top k.
export function topK(queryVec, queryNorm, rows, k = 5) {
  const scored = [];
  for (const row of rows) {
    if (!row.norm) continue;
    const score = cosine(queryVec, queryNorm, row._vec, row.norm);
    scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

// Keyword-only answering while the embedding backend is unavailable (A2): the
// store's vectors have different dimensions than the query's, but the text is
// still in D1 — score rows by how many question tokens they contain. Pure, so
// it is unit-tested. Storm questions need ≥2 token hits (they are short, and a
// single common word must not fire a precomputed answer); chunks need ≥1.
export function keywordAnswer(question, stormRows, chunkRows) {
  const toks = contentTokens(question);
  if (!toks.length) return null;
  const hits = (text) => {
    const t = String(text || '').toLowerCase();
    return toks.filter((tok) => t.includes(tok)).length;
  };
  let best = null;
  for (const r of stormRows) {
    const n = hits(r.question);
    if (n >= 2 && (!best || n > best.n)) best = { mode: 'L1', row: r, n };
  }
  if (best) return { mode: 'L1', text: best.row.answer, sources: [{ title: 'FAQ', url: null }], backend: 'keyword-fallback' };
  for (const r of chunkRows) {
    const n = hits(r.text);
    if (n >= 1 && (!best || n > best.n)) best = { mode: 'L2', row: r, n };
  }
  if (best) {
    return {
      mode: 'L2',
      text: best.row.text,
      sources: [{ title: best.row.title || 'Knowledge', url: best.row.url || null }],
      backend: 'keyword-fallback',
    };
  }
  return null;
}

// Loads all chunk/storm vectors for a bot from D1 with a short in-isolate
// cache (spares D1 row reads on the free tier; invalidated on ingest).
const cache = new Map(); // key -> { at, rows }

export function invalidateCache(botId, kind = 'chunks') {
  cache.delete(`${kind}:${botId}`);
}

export async function loadVectors(env, botId, kind = 'chunks') {
  const key = `${kind}:${botId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.rows;
  const table = kind === 'chunks' ? 'chunks' : 'storm';
  const cols = kind === 'chunks'
    ? 'id, doc_id, title, url, text, vec, norm, dims'
    : 'id, question, answer, qvec AS vec, norm, dims'; // storm stores its vector in `qvec`
  const res = await env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE bot_id = ?`).bind(botId).all();
  const rows = res.results.map((r) => ({ ...r, _vec: asInt8(r.vec, r.dims) }));
  cache.set(key, { at: Date.now(), rows });
  return rows;
}
