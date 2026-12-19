// SNAP v2 — hybrid retrieval: exact cosine over int8 vectors (D1 store) plus
// keyword scoring (D1 FTS5) fused with weighted Reciprocal Rank Fusion.
//
// Vectorize is the primary ANN index when bound; the D1 cosine path (ported
// from v1) remains the fallback so a bot stays answerable on the free tier
// without Vectorize, and so retrieval degrades gracefully during outages.
// The fusion below operates on candidate lists from either source — pure and
// unit-tested.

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

// rows: [{_vec, norm, ...extra}]; returns [{row, score}] sorted desc, top k.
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

// Keyword overlap scoring while embeddings are unavailable (A2, ported from
// v1): score rows by question-token hits. Storm questions need ≥2 hits.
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

// Lightweight lexical score for a candidate against the question — used to
// refine fused rankings (fraction of question content tokens present).
export function lexicalScore(question, text) {
  const toks = contentTokens(question);
  if (!toks.length) return 0;
  const t = String(text || '').toLowerCase();
  const hits = toks.filter((tok) => t.includes(tok)).length;
  return hits / toks.length;
}

// Weighted Reciprocal Rank Fusion over two ranked candidate lists.
// listA/listB: [{ id, ...payload }] ranked best-first; k controls rank damping.
// Returns fused list [{ ...payload, fused }] sorted desc.
export function fuseRrf(listA, listB, { k = 10, wA = 0.6, wB = 0.4, limit = 10 } = {}) {
  const scores = new Map();
  const rows = new Map();
  const add = (list, w) => {
    list.forEach((item, idx) => {
      const key = String(item.id);
      const contrib = w / (k + idx + 1);
      scores.set(key, (scores.get(key) || 0) + contrib);
      rows.set(key, { ...rows.get(key), ...item, id: key });
    });
  };
  add(listA, wA);
  add(listB, wB);
  return [...scores.entries()]
    .map(([id, fused]) => ({ ...rows.get(id), fused }))
    .sort((a, b) => b.fused - a.fused)
    .slice(0, limit);
}

// Hybrid selection: vector-scored candidates + FTS candidates → fused top list.
// vectorRows: [{row, score}] (already ranked); ftsRows: chunk rows ranked by FTS.
// Returns [{row, score}] shaped like topK() output so the answer pipeline can
// consume both backends interchangeably. Lexical overlap re-scores the fused
// list to break RRF ties.
export function hybridSelect(question, vectorRows, ftsRows, { topK: k = 5 } = {}) {
  if (!vectorRows.length) {
    return ftsRows.slice(0, k).map((r) => ({ row: r, score: lexicalScore(question, r.text) }));
  }
  if (!ftsRows.length) return vectorRows.slice(0, k);
  const scoreById = new Map(vectorRows.map((v) => [String(v.row.id), v.score]));
  const fused = fuseRrf(
    vectorRows.map((v) => ({ id: String(v.row.id), row: v.row })),
    ftsRows.map((r) => ({ id: String(r.id), row: r })),
    { limit: k * 3 }
  );
  // Keep the ORIGINAL vector score (the answer pipeline calibrates thresholds
  // per backend); lexical overlap re-ranks the fused list deterministically.
  return fused
    .map((f) => ({
      row: f.row,
      score: scoreById.get(f.id) ?? 0,
      lex: lexicalScore(question, f.row.text),
    }))
    .sort((a, b) => (b.lex - a.lex))
    .slice(0, k);
}

// In-isolate vector cache (ported from v1): spares D1 reads; invalidated on ingest.
const cache = new Map();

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
    : 'id, question, answer, qvec AS vec, norm, dims';
  const res = await env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE bot_id = ?`).bind(botId).all();
  const rows = res.results.map((r) => ({ ...r, _vec: asInt8(r.vec, r.dims) }));
  cache.set(key, { at: Date.now(), rows });
  return rows;
}
