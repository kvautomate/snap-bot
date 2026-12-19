// SNAP v2 — vector store. Two backends behind one interface:
//
//   1. Cloudflare Vectorize (env.VECTORIZE_INDEX bound) — true ANN search,
//      one metadata-filtered index per deployment (free tier friendly).
//   2. D1 int8 exact cosine (ported from v1) — always available, used when
//      Vectorize is not bound, when vector dims do not match the index, or
//      during Vectorize incidents.
//
// Vectors are ALWAYS stored in D1 (source of truth + citations); Vectorize
// holds a mirror. `vidx` on a chunk row marks whether the mirror is current
// (1 = in Vectorize, 0 = D1-only) so a reindex can converge partial failures.

import { asInt8, topK } from '../../shared/src/retrieval.js';

export function vectorizeAvailable(env, dims) {
  if (!env.VECTORIZE_INDEX) return false;
  if (dims && env.VECTORIZE_DIMS && Number(env.VECTORIZE_DIMS) !== Number(dims)) return false;
  return true;
}

// Mirror-upsert in batches of 100 (Vectorize max per request).
export async function vectorizeUpsert(env, botId, items) {
  // items: [{ id (chunk/storm row id), vec (Float32Array), kind }]
  if (!vectorizeAvailable(env)) return { mirrored: 0 };
  const vectors = items.map((it) => ({
    id: `${botId}:${it.kind}:${it.id}`,
    values: Array.from(it.vec),
    metadata: { botId, kind: it.kind, rowId: String(it.id) },
  }));
  let mirrored = 0;
  for (let i = 0; i < vectors.length; i += 100) {
    await env.VECTORIZE_INDEX.upsert(vectors.slice(i, i + 100));
    mirrored += Math.min(100, vectors.length - i);
  }
  return { mirrored };
}

// Mirror query. Returns [{ rowId, kind, score }] (no text — join from D1).
export async function vectorizeQuery(env, botId, queryVec, topK = 8) {
  if (!vectorizeAvailable(env, queryVec.length)) return [];
  const res = await env.VECTORIZE_INDEX.query({
    vector: Array.from(queryVec),
    topK,
    returnMetadata: 'all',
    filter: { botId },
  });
  const matches = (res && res.matches) || [];
  return matches.map((m) => ({
    rowId: (m.metadata && m.metadata.rowId) || String(m.id),
    kind: (m.metadata && m.metadata.kind) || 'chunk',
    score: m.score,
  }));
}

// Delete the whole bot's mirror (bot delete / full reindex).
export async function vectorizeDeleteAll(env, botId) {
  if (!vectorizeAvailable(env)) return;
  await env.VECTORIZE_INDEX.deleteByIds([`${botId}:chunk:*`]).catch(() => {});
  // deleteByIds needs exact ids; use metadata filter delete when available.
  try {
    await env.VECTORIZE_INDEX.deleteByMetadata({ filter: { botId } });
  } catch { /* older Vectorize builds: full reindex will overwrite */ }
}

// --- unified search over chunks: Vectorize (if usable) + D1 join, else D1 cosine ---

export async function searchChunks(env, botId, emb, { limit = 8, kinds = ['chunk'] } = {}) {
  const useV = vectorizeAvailable(env, emb.dims) && !emb.forceD1;
  if (useV) {
    const hits = await vectorizeQuery(env, botId, emb.vec, limit).catch(() => []);
    const chunkHits = hits.filter((h) => kinds.includes(h.kind));
    if (chunkHits.length) {
      const ids = chunkHits.map((h) => Number(h.rowId));
      const placeholders = ids.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT id, doc_id, title, url, text, dims FROM chunks WHERE bot_id = ? AND id IN (${placeholders})`
      ).bind(botId, ...ids).all();
      const byId = new Map(res.results.map((r) => [String(r.id), r]));
      return chunkHits
        .map((h) => ({ row: byId.get(h.rowId), score: h.score }))
        .filter((x) => x.row)
        .map((x) => ({ row: { ...x.row, _vec: null }, score: x.score }));
    }
    // Vectorize returned nothing usable → fall through to D1.
  }
  const rows = await env.DB.prepare(
    'SELECT id, doc_id, title, url, text, vec, norm, dims FROM chunks WHERE bot_id = ?'
  ).bind(botId).all();
  const withVec = rows.results.map((r) => ({ ...r, _vec: asInt8(r.vec, r.dims) }));
  if (withVec.length && withVec[0].dims !== emb.dims) return []; // dims mismatch: no vector path
  return topK(emb.vec, emb.norm, withVec, limit);
}

// Same for storm (FAQ) rows.
export async function searchStorm(env, botId, emb, { limit = 1 } = {}) {
  const useV = vectorizeAvailable(env, emb.dims) && !emb.forceD1;
  if (useV) {
    const hits = await vectorizeQuery(env, botId, emb.vec, limit).catch(() => []);
    const stormHits = hits.filter((h) => h.kind === 'storm');
    if (stormHits.length) {
      const ids = stormHits.map((h) => Number(h.rowId));
      const placeholders = ids.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT id, question, answer, dims FROM storm WHERE bot_id = ? AND id IN (${placeholders}) AND active = 1`
      ).bind(botId, ...ids).all();
      const byId = new Map(res.results.map((r) => [String(r.id), r]));
      return stormHits
        .map((h) => ({ row: byId.get(h.rowId), score: h.score }))
        .filter((x) => x.row)
        .map((x) => ({ row: { ...x.row, _vec: null }, score: x.score }));
    }
  }
  const rows = await env.DB.prepare(
    'SELECT id, question, answer, qvec AS vec, norm, dims FROM storm WHERE bot_id = ? AND active = 1'
  ).bind(botId).all();
  const withVec = rows.results.map((r) => ({ ...r, _vec: asInt8(r.vec, r.dims) }));
  if (withVec.length && withVec[0].dims !== emb.dims) return [];
  return topK(emb.vec, emb.norm, withVec, limit);
}

// Keyword candidates via FTS5 (hybrid retrieval second leg). Returns rows
// ranked by bm25. Empty on FTS syntax errors (sanitized query).
export async function ftsChunks(env, botId, question, { limit = 8 } = {}) {
  const toks = String(question || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || [];
  if (!toks.length) return [];
  const q = toks.filter((t) => t.length >= 3).slice(0, 12).map((t) => '"' + t.replace(/"/g, '') + '"').join(' OR ');
  if (!q) return [];
  try {
    const res = await env.DB.prepare(
      `SELECT c.id, c.doc_id, c.title, c.url, c.text, bm25(chunks_fts) AS rank
       FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
       WHERE chunks_fts MATCH ?1 AND c.bot_id = ?2
       ORDER BY rank LIMIT ?3`
    ).bind(q, botId, limit).all();
    return res.results;
  } catch {
    return [];
  }
}
