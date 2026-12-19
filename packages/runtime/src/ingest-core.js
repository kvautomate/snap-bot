// SNAP v2 — ingestion core. The extract → chunk → embed → store pipeline.
// Runs inside Workflows (background, unlimited size) and synchronously for
// small admin ingests. Vectors live in D1 (source of truth) and mirror into
// Vectorize when the binding is present.

import { newId, nowIso, parseJson, httpError } from '../../shared/src/util.js';
import { chunkText } from '../../shared/src/chunker.js';
import { embedMany, HASH_DIMS } from '../../shared/src/embeddings.js';
import { invalidateCache } from '../../shared/src/retrieval.js';
import { chatOnce } from '../../shared/src/providers.js';
import { vectorizeUpsert, vectorizeAvailable, vectorizeDeleteAll } from './store.js';

export const CHUNKS_PER_BOT_CAP = 20000;      // sanity ceiling per bot (v1 had 1000)
export const CHUNKS_PER_DOC_CAP = 4000;       // chunker hard cap

// Per-bot chunk ceiling from env (tier control: free accounts can set a lower cap).
export function chunkCap(env) {
  return Math.max(100, Number(env && env.CHUNK_CAP) || CHUNKS_PER_BOT_CAP);
}

export function chunkCapError(existing, incoming, cap) {
  if (existing + incoming <= cap) return null;
  return `Chunk limit reached: this bot already has ${existing} chunks and this content would add ${incoming} more (cap: ${cap}). Delete unneeded documents first.`;
}

export function parseBot(row) {
  if (!row) return null;
  return {
    ...row,
    refuse_topics: parseJson(row.refuse_topics, []),
    live_intents: parseJson(row.live_intents, []),
    brand: parseJson(row.brand, {}),
    flow_json: parseJson(row.flow_json, null),
    cascade: (() => {
      // legacy default upgrade: bots stored with the old 0.75 retrieval
      // threshold move to the calibrated 0.6 default unless set explicitly
      const c = { stormThreshold: 0.88, retrievalThreshold: 0.6, llmEnabled: true, ...parseJson(row.cascade, {}) };
      if (c.retrievalThreshold === 0.75) c.retrievalThreshold = 0.6;
      return c;
    })(),
  };
}

export async function getBot(env, botId) {
  const row = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(botId).first();
  return row && row.active ? parseBot(row) : null;
}

// Provider rows with decrypted API keys (never leaves the server unmasked).
export async function listProviders(env, decrypt = false) {
  const res = await env.DB.prepare('SELECT * FROM providers ORDER BY is_default DESC, created_at ASC').all();
  const { decryptSecret } = await import('./auth.js');
  const out = [];
  for (const row of res.results) {
    const p = { ...row };
    delete p.api_key_enc;
    if (decrypt && row.api_key_enc) p.apiKey = await decryptSecret(env, row.api_key_enc);
    out.push(p);
  }
  return out;
}

export async function resolveEmbeddingProvider(env, bot) {
  const pref = bot.embedding_provider || 'auto';
  if (!pref || pref === 'auto' || pref === 'hash' || pref === 'workers-ai') return null;
  const row = await env.DB.prepare('SELECT * FROM providers WHERE id = ? AND enabled = 1').bind(pref).first();
  if (!row) return null;
  const { decryptSecret } = await import('./auth.js');
  return { ...row, apiKey: row.api_key_enc ? await decryptSecret(env, row.api_key_enc) : null };
}

async function storeDims(env, botId) {
  const c = await env.DB.prepare('SELECT dims FROM chunks WHERE bot_id = ? LIMIT 1').bind(botId).first();
  if (c) return c.dims;
  const s = await env.DB.prepare('SELECT dims FROM storm WHERE bot_id = ? LIMIT 1').bind(botId).first();
  return s ? s.dims : null;
}

// A1 (ported from v1): never write vectors whose dims differ from the store.
export function backendCompatError(storeDims, embed, deliberateHash = false) {
  if (!storeDims || embed.dims === storeDims) return null;
  if (embed.backend === 'hash' && !deliberateHash) {
    return `Aborted: the embedding backend fell back to the offline hashing embedder (${embed.dims} dims), but this bot's knowledge store was built with ${storeDims} dims — writing would corrupt search. Deployed: the Workers AI quota resets at midnight UTC, try again shortly.`;
  }
  return `Aborted: backend "${embed.backend}" produces ${embed.dims}-dim vectors, but the knowledge store uses ${storeDims} dims. Reindex this bot first, then try again.`;
}

// Store already-extracted text as a document (chunk → embed → index).
// opts: { botId, name, sourceType, sourceRef, text, r2Key?, jobId?, bytes? }
export async function ingestExtracted(env, bot, providerRow, opts) {
  const text = String(opts.text || '');
  if (!text.trim()) httpError(400, 'No text content found to ingest.');
  const pieces = chunkText(text);
  if (!pieces.length) httpError(400, 'This document produced no usable chunks — it may be empty or boilerplate only.');

  const existing = await env.DB.prepare('SELECT COUNT(*) AS n FROM chunks WHERE bot_id = ?').bind(bot.id).first();
  const capErr = chunkCapError(existing ? existing.n : 0, pieces.length, chunkCap(env));
  if (capErr) httpError(400, capErr);

  const embed = await embedMany(env, bot, pieces.map((p) => p.text), providerRow);
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);

  const docId = opts.docId || newId();
  const created = nowIso();
  const status = opts.sourceType === 'url' ? 'ready' : 'ready';

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO docs (id, bot_id, name, source_type, source_ref, status, chunk_count, bytes, r2_key, job_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(docId, bot.id, opts.name || 'Untitled', opts.sourceType || 'text', opts.sourceRef || null, status,
      pieces.length, opts.bytes || text.length, opts.r2Key || null, opts.jobId || null, created, created),
    ...pieces.map((piece, i) => env.DB.prepare(
      'INSERT INTO chunks (bot_id, doc_id, ord, title, url, text, vec, norm, dims, vidx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(bot.id, docId, i, piece.title || null, opts.sourceRef || null, piece.text,
      embed.items[i].vecB64, embed.items[i].norm, embed.items[i].dims,
      vectorizeAvailable(env, embed.dims) ? 1 : 0)),
  ]);

  invalidateCache(bot.id, 'chunks');
  // Mirror into Vectorize (chunk row ids now exist).
  if (vectorizeAvailable(env, embed.dims)) {
    try { await mirrorDocVectors(env, bot, docId); } catch { /* mirror is best-effort; D1 remains the source of truth */ }
  }
  return { docId, chunks: pieces.length, backend: embed.backend, dims: embed.dims };
}

// Mirror an existing document's stored int8 vectors into Vectorize (reads back
// the quantized vectors and dequantizes approximately — the quantized vector
// IS the stored representation, so the mirror matches the D1 store exactly).
export async function mirrorDocVectors(env, bot, docId) {
  if (!vectorizeAvailable(env)) return { mirrored: 0 };
  const rows = await env.DB.prepare(
    'SELECT id, vec, dims FROM chunks WHERE bot_id = ? AND doc_id = ?'
  ).bind(bot.id, docId).all();
  const { asInt8 } = await import('../../shared/src/retrieval.js');
  const items = rows.results.map((r) => ({
    id: r.id,
    kind: 'chunk',
    vec: Int8ToFloat(asInt8(r.vec, r.dims)),
  }));
  await vectorizeUpsert(env, bot.id, items);
  await env.DB.prepare('UPDATE chunks SET vidx = 1 WHERE bot_id = ? AND doc_id = ?').bind(bot.id, docId).run();
  return { mirrored: items.length };
}

export function Int8ToFloat(q) {
  const out = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) out[i] = q[i] / 127;
  return out;
}

// --- document lifecycle ---

export async function deleteDoc(env, botId, docId) {
  const doc = await env.DB.prepare('SELECT id, name FROM docs WHERE id = ? AND bot_id = ?').bind(docId, botId).first();
  if (!doc) httpError(404, 'Document not found.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM chunks WHERE bot_id = ? AND doc_id = ?').bind(botId, docId),
    env.DB.prepare('DELETE FROM docs WHERE id = ?').bind(docId),
  ]);
  invalidateCache(botId, 'chunks');
  if (vectorizeAvailable(env)) await vectorizeDeleteAll(env, botId); // coarse: full re-mirror on next reindex
  return { deleted: doc.name };
}

// --- reindex (re-embed everything with the current backend) ---

export async function reindexStep(env, bot, providerRow, { limit = 25, after = null } = {}) {
  let calls = 0;
  let backend = null;
  const cur = after && typeof after === 'object' ? after : {};
  const afterC = Number(cur.c) || 0;
  const afterS = Number(cur.s) || 0;

  const chunkRows = await env.DB.prepare(
    'SELECT id, text, dims FROM chunks WHERE bot_id = ? AND id > ? ORDER BY id LIMIT ?'
  ).bind(bot.id, afterC, limit * 32).all();
  const stormRows = await env.DB.prepare(
    'SELECT id, question, dims FROM storm WHERE bot_id = ? AND id > ? ORDER BY id LIMIT ?'
  ).bind(bot.id, afterS, limit * 32).all();
  const { asInt8 } = await import('../../shared/src/retrieval.js');
  const anyReal = chunkRows.results.some((r) => r.dims !== HASH_DIMS) || stormRows.results.some((r) => r.dims !== HASH_DIMS);
  const deliberateHash = (bot.embedding_provider || 'auto') === 'hash';
  let targetDims = null;

  const chunkUpdates = [];
  const mirrorItems = [];
  let chunkProcessed = 0;
  let lastC = afterC;
  for (let i = 0; i < chunkRows.results.length && calls < limit; i += 32) {
    const batch = chunkRows.results.slice(i, i + 32);
    const embed = await embedMany(env, bot, batch.map((c) => c.text), providerRow);
    if (embed.backend === 'hash' && anyReal && !deliberateHash) {
      httpError(409, 'Reindex aborted: the embedding backend fell back to the offline hashing embedder — running it would downgrade your semantic index. Try again after the quota resets.');
    }
    if (targetDims === null) targetDims = embed.dims;
    if (embed.dims !== targetDims) {
      httpError(409, 'Reindex aborted: the embedding backend changed mid-run (vector dimensions changed). Nothing was corrupted — run Reindex again to finish.');
    }
    backend = embed.backend;
    calls++;
    batch.forEach((c, j) => {
      chunkUpdates.push(
        env.DB.prepare('UPDATE chunks SET vec = ?, norm = ?, dims = ?, vidx = 0 WHERE id = ?')
          .bind(embed.items[j].vecB64, embed.items[j].norm, embed.dims, c.id)
      );
      mirrorItems.push({ id: c.id, kind: 'chunk', vec: embed.floats[j] });
    });
    chunkProcessed += batch.length;
    lastC = batch[batch.length - 1].id;
  }
  if (chunkUpdates.length) await env.DB.batch(chunkUpdates);

  const stormUpdates = [];
  const mirrorStorm = [];
  let stormProcessed = 0;
  let lastS = afterS;
  for (let i = 0; i < stormRows.results.length && calls < limit; i += 32) {
    const batch = stormRows.results.slice(i, i + 32);
    const embed = await embedMany(env, bot, batch.map((s) => s.question), providerRow);
    if (embed.backend === 'hash' && anyReal && !deliberateHash) {
      httpError(409, 'Reindex aborted: the embedding backend fell back to the offline hashing embedder — running it would downgrade your semantic index. Try again after the quota resets.');
    }
    if (embed.dims !== targetDims) {
      httpError(409, 'Reindex aborted: the embedding backend changed mid-run. Run Reindex again to finish.');
    }
    backend = embed.backend;
    calls++;
    batch.forEach((s, j) => {
      stormUpdates.push(
        env.DB.prepare('UPDATE storm SET qvec = ?, norm = ?, dims = ?, vidx = 0 WHERE id = ?')
          .bind(embed.items[j].vecB64, embed.items[j].norm, embed.dims, s.id)
      );
      mirrorStorm.push({ id: s.id, kind: 'storm', vec: embed.floats[j] });
    });
    stormProcessed += batch.length;
    lastS = batch[batch.length - 1].id;
  }
  if (stormUpdates.length) await env.DB.batch(stormUpdates);

  if (vectorizeAvailable(env, targetDims)) {
    await vectorizeUpsert(env, bot.id, mirrorItems.concat(mirrorStorm));
    if (mirrorItems.length) {
      const ids = mirrorItems.map((m) => m.id);
      const ph = ids.map(() => '?').join(',');
      await env.DB.prepare(`UPDATE chunks SET vidx = 1 WHERE id IN (${ph})`).bind(...ids).run();
    }
    if (mirrorStorm.length) {
      const ids = mirrorStorm.map((m) => m.id);
      const ph = ids.map(() => '?').join(',');
      await env.DB.prepare(`UPDATE storm SET vidx = 1 WHERE id IN (${ph})`).bind(...ids).run();
    }
  }
  if (chunkUpdates.length || stormUpdates.length) {
    invalidateCache(bot.id, 'chunks');
    invalidateCache(bot.id, 'storm');
  }

  const cnt = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM chunks WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('SELECT COUNT(*) AS n FROM storm WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('SELECT COUNT(*) AS n FROM chunks WHERE bot_id = ? AND id > ?').bind(bot.id, lastC),
    env.DB.prepare('SELECT COUNT(*) AS n FROM storm WHERE bot_id = ? AND id > ?').bind(bot.id, lastS),
  ]);
  const total = cnt[0].results[0].n + cnt[1].results[0].n;
  const remaining = cnt[2].results[0].n + cnt[3].results[0].n;
  return {
    processed: chunkProcessed + stormProcessed,
    remaining,
    total,
    chunks: { total: cnt[0].results[0].n, processed: chunkProcessed },
    storm: { total: cnt[1].results[0].n, processed: stormProcessed },
    backend,
    nextAfter: { c: lastC, s: lastS },
  };
}

// --- Question Storm (ported from v1) ---

function parseStormJson(raw) {
  let s = String(raw).trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) throw new Error('The model did not return a JSON array. Try again, or pick a different provider.');
  const arr = JSON.parse(s.slice(a, b + 1));
  const items = arr
    .filter((x) => x && typeof x.q === 'string' && typeof x.a === 'string' && x.q.trim() && x.a.trim())
    .map((x) => ({ q: x.q.trim().slice(0, 300), a: x.a.trim().slice(0, 1500) }));
  if (!items.length) throw new Error('The model returned no usable Q&A pairs.');
  return items;
}

export async function generateStorm(env, bot, provider, count, providerRow = null) {
  if (!provider) httpError(400, 'Storm generation needs an LLM provider. The built-in Workers AI works with no key on a deployed Worker.');
  const n = Math.max(1, Math.min(20, Number(count) || 5));
  const rows = await env.DB.prepare('SELECT text FROM chunks WHERE bot_id = ? ORDER BY id LIMIT 14').bind(bot.id).all();
  if (!rows.results.length) httpError(400, 'Add some knowledge first — storm questions are drafted from your documents.');
  const snippets = rows.results.map((r, i) => `[${i + 1}] ${r.text.slice(0, 900)}`).join('\n\n').slice(0, 12000);

  const messages = [
    { role: 'system', content: 'You write FAQ entries for a customer-support chatbot. Use ONLY the knowledge provided. Answers must be short (1-3 sentences), factual and helpful. Respond with STRICT JSON only: an array of objects with keys "q" and "a". No markdown fences, no commentary.' },
    { role: 'user', content: `KNOWLEDGE:\n${snippets}\n\nTask: write ${n} diverse questions a customer would realistically ask, each with its best answer strictly from the knowledge above. Cover the most important topics first. Return the JSON array only.` },
  ];

  const out = await chatOnce(env, provider, { messages, maxTokens: 2500, temperature: 0.5 });
  const items = parseStormJson(out.text).slice(0, n);

  const embed = await embedMany(env, bot, items.map((x) => x.q), providerRow);
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);
  const created = nowIso();
  await env.DB.batch(items.map((x, i) =>
    env.DB.prepare('INSERT INTO storm (bot_id, question, answer, qvec, norm, dims, vidx, active, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
      .bind(bot.id, x.q, x.a, embed.items[i].vecB64, embed.items[i].norm, embed.dims, vectorizeAvailable(env, embed.dims) ? 1 : 0, 'generated', created)
  ));
  if (vectorizeAvailable(env, embed.dims)) {
    // Resolve the inserted row ids, then mirror.
    const back = await env.DB.prepare(
      `SELECT id, question FROM storm WHERE bot_id = ? AND created_at = ? AND origin = 'generated'`
    ).bind(bot.id, created).all();
    const byQ = new Map(back.results.map((r) => [r.question, r.id]));
    await vectorizeUpsert(env, bot.id, items
      .map((x) => ({ id: byQ.get(x.q), kind: 'storm', vec: embed.floats[items.indexOf(x)] }))
      .filter((x) => x.id));
  }
  invalidateCache(bot.id, 'storm');
  return { created: items.length, backend: embed.backend, items };
}

export async function addStormEntry(env, bot, providerRow, { question, answer }) {
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!q || !a) httpError(400, 'Both question and answer are required.');
  const embed = await embedMany(env, bot, [q], providerRow);
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);
  const r = await env.DB.prepare('INSERT INTO storm (bot_id, question, answer, qvec, norm, dims, vidx, active, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
    .bind(bot.id, q.slice(0, 300), a.slice(0, 1500), embed.items[0].vecB64, embed.items[0].norm, embed.dims, vectorizeAvailable(env, embed.dims) ? 1 : 0, 'manual', nowIso()).run();
  if (vectorizeAvailable(env, embed.dims)) {
    await vectorizeUpsert(env, bot.id, [{ id: r.meta.last_row_id, kind: 'storm', vec: embed.floats[0] }]);
  }
  invalidateCache(bot.id, 'storm');
  return { id: r.meta.last_row_id, backend: embed.backend };
}

export async function promoteUnknown(env, bot, providerRow, messageId, answer) {
  const msg = await env.DB.prepare('SELECT id, content, promoted FROM messages WHERE id = ? AND bot_id = ? AND role = ?')
    .bind(messageId, bot.id, 'user').first();
  if (!msg) httpError(404, 'Question not found.');
  if (msg.promoted) httpError(409, 'This question was already promoted.');
  if (!answer || !String(answer).trim()) httpError(400, 'Write the correct answer first.');
  const res = await addStormEntry(env, bot, providerRow, { question: msg.content, answer });
  await env.DB.prepare('UPDATE messages SET promoted = 1 WHERE id = ?').bind(messageId).run();
  return res;
}
