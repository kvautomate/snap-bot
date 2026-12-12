// SNAP — knowledge ingest: text/URL → clean → chunk → embed → store.
// Also: Question-Storm generation (LLM drafts likely questions + answers at
// build time so the runtime Cascade can answer instantly without an LLM call)
// and reindexing when the embedding backend changes.

import { newId, nowIso, fetchWithTimeout, HttpError, httpError } from './util.js';
import { embedMany, HASH_DIMS } from './embeddings.js';
import { invalidateCache } from './retrieval.js';
import { chatOnce } from './llm.js';

const MAX_DOC_BYTES = 200000;   // per document
const MAX_CHUNKS_PER_DOC = 200; // keeps a single ingest request inside free-tier CPU/subrequest limits
const CHUNK_MAX = 900;
const CHUNK_OVERLAP = 120;
const CRAWL_MAX_PAGES = 20;     // same-domain pages followed per URL ingest (README: "same-domain links")
export const CHUNKS_PER_BOT_CAP = 1000; // per-bot ceiling across all documents (E10)

export function stripHtml(html) {
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
       .replace(/<style[\s\S]*?<\/style>/gi, ' ')
       .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
       .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|table)>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
       .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
       .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
  return s.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export function extractTitle(html, fallback) {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripHtml(m[1]).slice(0, 200) : fallback;
}

function extractLinks(html, base) {
  const out = [];
  try {
    const b = new URL(base);
    const re = /<a[^>]+href=["']([^"'#]+)["']/gi;
    let m;
    while ((m = re.exec(html)) && out.length < 50) {
      try {
        const u = new URL(m[1], b);
        if (u.host === b.host && /^https?:$/.test(u.protocol)
          && !/\.(png|jpe?g|gif|svg|webp|pdf|zip|css|js|ico)$/i.test(u.pathname)) {
          out.push(u.href.split('#')[0]);
        }
      } catch { /* skip malformed href */ }
    }
  } catch { /* invalid base URL */ }
  return [...new Set(out)];
}

export function chunkText(text, maxLen = CHUNK_MAX, maxPieces = MAX_CHUNKS_PER_DOC) {
  const paras = String(text).split(/\n{2,}/).map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p.length > 20);

  const splitLong = (p) => {
    const out = [];
    const sentences = p.match(/[^.!?。！？]+[.!?。！？]*/g) || [p];
    let cur = '';
    for (const sent of sentences) {
      if (sent.length > maxLen) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        for (let i = 0; i < sent.length; i += maxLen) out.push(sent.slice(i, i + maxLen));
        continue;
      }
      if ((cur + ' ' + sent).trim().length > maxLen) {
        out.push(cur.trim());
        cur = cur.slice(Math.max(0, cur.length - CHUNK_OVERLAP)) + ' ' + sent; // overlap
      } else {
        cur = cur ? cur + ' ' + sent : sent;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  const pieces = [];
  let cur = '';
  for (const p of paras) {
    const parts = p.length > maxLen ? splitLong(p) : [p];
    for (const part of parts) {
      if (cur && cur.length + part.length + 1 > maxLen) {
        pieces.push(cur);
        cur = part;
      } else {
        cur = cur ? cur + '\n' + part : part;
      }
    }
  }
  if (cur.trim()) pieces.push(cur);
  return pieces.slice(0, maxPieces === Infinity ? pieces.length : maxPieces);
}

export async function crawlPage(url) {
  const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'SNAP-chatbot/1.0 (+knowledge-ingest)' } }, 15000);
  if (!r.ok) throw new Error(`Fetch failed with HTTP ${r.status} for ${url}`);
  const ct = r.headers.get('Content-Type') || '';
  const raw = await r.text();
  if (ct.includes('html')) {
    return { url, title: extractTitle(raw, url), text: stripHtml(raw), links: extractLinks(raw, url) };
  }
  return { url, title: url.split('/').pop() || url, text: raw, links: [] };
}

// Bounded same-domain crawl (H18): the requested page plus up to CRAWL_MAX_PAGES-1
// same-host links, breadth-first. The start page must succeed; failures on
// linked pages are skipped. extractLinks() already restricts to the same host.
export async function crawlSite(url, maxPages = CRAWL_MAX_PAGES) {
  const pages = [];
  const seen = new Set([url.split('#')[0]]);
  const queue = [url];
  while (queue.length && pages.length < maxPages) {
    const u = queue.shift();
    let page;
    try {
      page = await crawlPage(u);
    } catch (e) {
      if (!pages.length) throw e; // the requested page itself failed
      continue; // a linked page is unreachable — skip it
    }
    pages.push(page);
    for (const link of (page.links || []).slice(0, 40)) {
      if (seen.has(link)) continue;
      seen.add(link);
      queue.push(link);
    }
  }
  return pages;
}

// --- data-integrity + capacity guards ---

async function storeDims(env, botId) {
  const c = await env.DB.prepare('SELECT dims FROM chunks WHERE bot_id = ? LIMIT 1').bind(botId).first();
  if (c) return c.dims;
  const s = await env.DB.prepare('SELECT dims FROM storm WHERE bot_id = ? LIMIT 1').bind(botId).first();
  return s ? s.dims : null;
}

// A1: vectors whose dims differ from the bot's existing store must never be
// written. A hash-fallback ingest during a Workers AI outage would otherwise
// corrupt retrieval silently — mixed-dimension stores still "work" but score
// wrongly (dotInt8 compares over the shorter length). A DELIBERATE hash choice
// (bot embedding_provider = 'hash') is not a fallback, but switching stores to
// it still requires a reindex, so the mismatch error applies. Pure, unit-tested.
export function backendCompatError(storeDims, embed, deliberateHash = false) {
  if (!storeDims || embed.dims === storeDims) return null;
  if (embed.backend === 'hash' && !deliberateHash) {
    return `Aborted: the embedding backend fell back to the offline hashing embedder (${embed.dims} dims), but this bot's knowledge store was built with ${storeDims} dims — writing would corrupt search. Deployed: the Workers AI quota resets at midnight UTC, try again shortly. Local: add an embeddings provider under LLM Providers.`;
  }
  return `Aborted: backend "${embed.backend}" produces ${embed.dims}-dim vectors, but the knowledge store uses ${storeDims} dims. Reindex this bot on the Knowledge page first, then try again.`;
}

// E10: per-bot ceiling across all documents. Pure, unit-tested.
export function chunkCapError(existing, incoming, cap = CHUNKS_PER_BOT_CAP) {
  if (existing + incoming <= cap) return null;
  return `Chunk limit reached: this bot already has ${existing} chunks and this document would add ${incoming} more (cap: ${cap}). Delete unneeded documents, or split the content across bots.`;
}

// Ingest one document (text already fetched, or a URL to crawl).
export async function ingestDocument(env, bot, providerRow, opts) {
  let title = opts.name || '';
  let sourceRef = opts.url || null;
  let pieces = []; // [{ text, url }]

  if (opts.sourceType === 'url') {
    const pages = await crawlSite(opts.url);
    title = title || pages[0].title;
    for (const p of pages) {
      // No piece cap here — the combined list is capped (and flagged) below.
      for (const t of chunkText(String(p.text || '').slice(0, MAX_DOC_BYTES), CHUNK_MAX, Infinity)) {
        pieces.push({ text: t, url: p.url });
      }
      if (pieces.length >= MAX_CHUNKS_PER_DOC) break;
    }
  } else {
    const text = String(opts.text || '').slice(0, MAX_DOC_BYTES);
    if (!text.trim()) httpError(400, 'No text content found to ingest.');
    for (const t of chunkText(text, CHUNK_MAX, Infinity)) pieces.push({ text: t, url: null });
  }
  if (!pieces.length) {
    httpError(400, 'This document produced no usable chunks — it may be mostly markup or boilerplate.');
  }

  // F13: never embed/store a "document truncated" note as a chunk (it used to
  // become a source citation!) — surface it to the dashboard instead.
  const truncated = pieces.length > MAX_CHUNKS_PER_DOC;
  pieces = pieces.slice(0, MAX_CHUNKS_PER_DOC);

  // E10: enforce the per-bot chunk ceiling.
  const existing = await env.DB.prepare('SELECT COUNT(*) AS n FROM chunks WHERE bot_id = ?').bind(bot.id).first();
  const capErr = chunkCapError(existing ? existing.n : 0, pieces.length);
  if (capErr) httpError(400, capErr);

  const embed = await embedMany(env, bot, pieces.map((p) => p.text), providerRow);

  // A1: refuse to write vectors with dims that differ from the existing store.
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);

  const docId = newId();
  const created = nowIso();

  const stmts = [
    env.DB.prepare('INSERT INTO docs (id, bot_id, name, source_type, source_ref, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(docId, bot.id, title || 'Untitled', opts.sourceType, sourceRef, pieces.length, created),
  ];
  pieces.forEach((piece, i) => {
    stmts.push(
      env.DB.prepare('INSERT INTO chunks (bot_id, doc_id, ord, title, url, text, vec, norm, dims) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(bot.id, docId, i, title || null, piece.url || sourceRef, piece.text, embed.items[i].vecB64, embed.items[i].norm, embed.items[i].dims)
    );
  });
  await env.DB.batch(stmts);
  invalidateCache(bot.id, 'chunks');
  return { docId, chunks: pieces.length, backend: embed.backend, dims: embed.dims, truncated };
}

// Re-embed every stored vector (chunks AND storm/FAQ entries) with the bot's
// current embedding backend. Returns after processing `limit` embedding calls
// (bounded per request so a big library stays inside free-tier subrequest
// limits); the dashboard loops, passing back `nextAfter`, until remaining === 0.
// Pages with a row-id cursor: a library bigger than one request's budget still
// converges, and storm entries cannot starve behind chunks. Storm entries are
// included because layer L1 dies with a dimension mismatch if they keep the
// previous backend while chunks are re-embedded (F-04).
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
  // A1: if the store holds real (non-hash) embeddings, a hash-fallback reindex
  // must never silently downgrade it; and dims must stay consistent mid-run.
  // A bot deliberately set to "offline hashing" is not a fallback.
  const anyReal = chunkRows.results.some((r) => r.dims !== HASH_DIMS) || stormRows.results.some((r) => r.dims !== HASH_DIMS);
  const deliberateHash = (bot.embedding_provider || 'auto') === 'hash';
  let targetDims = null;

  const chunkUpdates = [];
  let chunkProcessed = 0;
  let lastC = afterC;
  for (let i = 0; i < chunkRows.results.length && calls < limit; i += 32) {
    const batch = chunkRows.results.slice(i, i + 32);
    const embed = await embedMany(env, bot, batch.map((c) => c.text), providerRow);
    if (embed.backend === 'hash' && anyReal && !deliberateHash) {
      httpError(409, 'Reindex aborted: the embedding backend fell back to the offline hashing embedder — running it would downgrade your semantic index to keyword-level matching. Deployed: the Workers AI quota resets at midnight UTC; try again shortly.');
    }
    if (targetDims === null) targetDims = embed.dims;
    if (embed.dims !== targetDims) {
      httpError(409, 'Reindex aborted: the embedding backend changed mid-run (vector dimensions changed). Nothing was corrupted — rows re-embedded so far are consistent; run Reindex again to finish.');
    }
    backend = embed.backend;
    calls++;
    batch.forEach((c, j) => {
      chunkUpdates.push(
        env.DB.prepare('UPDATE chunks SET vec = ?, norm = ?, dims = ? WHERE id = ?')
          .bind(embed.items[j].vecB64, embed.items[j].norm, embed.dims, c.id)
      );
    });
    chunkProcessed += batch.length;
    lastC = batch[batch.length - 1].id;
  }
  if (chunkUpdates.length) await env.DB.batch(chunkUpdates);

  const stormUpdates = [];
  let stormProcessed = 0;
  let lastS = afterS;
  for (let i = 0; i < stormRows.results.length && calls < limit; i += 32) {
    const batch = stormRows.results.slice(i, i + 32);
    const embed = await embedMany(env, bot, batch.map((s) => s.question), providerRow);
    if (embed.backend === 'hash' && anyReal && !deliberateHash) {
      httpError(409, 'Reindex aborted: the embedding backend fell back to the offline hashing embedder — running it would downgrade your semantic index to keyword-level matching. Deployed: the Workers AI quota resets at midnight UTC; try again shortly.');
    }
    if (embed.dims !== targetDims) {
      httpError(409, 'Reindex aborted: the embedding backend changed mid-run (vector dimensions changed). Nothing was corrupted — rows re-embedded so far are consistent; run Reindex again to finish.');
    }
    backend = embed.backend;
    calls++;
    batch.forEach((s, j) => {
      stormUpdates.push(
        env.DB.prepare('UPDATE storm SET qvec = ?, norm = ?, dims = ? WHERE id = ?')
          .bind(embed.items[j].vecB64, embed.items[j].norm, embed.dims, s.id)
      );
    });
    stormProcessed += batch.length;
    lastS = batch[batch.length - 1].id;
  }
  if (stormUpdates.length) await env.DB.batch(stormUpdates);

  if (chunkUpdates.length || stormUpdates.length) {
    invalidateCache(bot.id, 'chunks');
    invalidateCache(bot.id, 'storm');
  }

  // Exact counts (cheap): total rows for display, rows still after the cursor.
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
    dimsChanged: backend ? null : (chunkRows.results[0] ? chunkRows.results[0].dims : null),
  };
}

// --- Question Storm ---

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
  if (!items.length) throw new Error('The model returned no usable Q&A pairs. Try again or add entries manually.');
  return items;
}

export async function generateStorm(env, bot, provider, count, providerRow = null) {
  if (!provider) {
    httpError(400,
      'Storm generation needs an LLM provider. Deployed: the built-in Cloudflare Workers AI works with no key. '
      + 'On localhost: add a free provider (Groq / Gemini / OpenRouter) under "LLM Providers" — or add Q&A entries manually below.'
    );
  }
  const n = Math.max(1, Math.min(20, Number(count) || 5));
  const rows = await env.DB.prepare('SELECT text FROM chunks WHERE bot_id = ? ORDER BY id LIMIT 14').bind(bot.id).all();
  if (!rows.results.length) httpError(400, 'Add some knowledge first — storm questions are drafted from your documents.');
  const snippets = rows.results.map((r, i) => `[${i + 1}] ${r.text.slice(0, 900)}`).join('\n\n').slice(0, 12000);

  const messages = [
    {
      role: 'system',
      content: 'You write FAQ entries for a customer-support chatbot. Use ONLY the knowledge provided. Answers must be short (1-3 sentences), factual and helpful. Respond with STRICT JSON only: an array of objects with keys "q" and "a". No markdown fences, no commentary.',
    },
    {
      role: 'user',
      content: `KNOWLEDGE:\n${snippets}\n\nTask: write ${n} diverse questions a customer would realistically ask, each with its best answer strictly from the knowledge above. Cover the most important topics first. Return the JSON array only.`,
    },
  ];

  const out = await chatOnce(env, provider, { messages, maxTokens: 2500, temperature: 0.5 });
  const items = parseStormJson(out.text).slice(0, n);

  // Embed with the bot's own embedding provider (same as manual Q&A entries
  // and reindex) so generated questions match at query time (F-05).
  const embed = await embedMany(env, bot, items.map((x) => x.q), providerRow);
  // A1: never write storm vectors with dims that differ from the existing store.
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);
  const created = nowIso();
  await env.DB.batch(items.map((x, i) =>
    env.DB.prepare('INSERT INTO storm (bot_id, question, answer, qvec, norm, dims, active, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
      .bind(bot.id, x.q, x.a, embed.items[i].vecB64, embed.items[i].norm, embed.dims, 'generated', created)
  ));
  invalidateCache(bot.id, 'storm');
  return { created: items.length, backend: embed.backend, items };
}

export async function addStormEntry(env, bot, providerRow, { question, answer }) {
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!q || !a) httpError(400, 'Both question and answer are required.');
  const embed = await embedMany(env, bot, [q], providerRow);
  // A1: never write storm vectors with dims that differ from the existing store.
  const compat = backendCompatError(await storeDims(env, bot.id), embed, (bot.embedding_provider || 'auto') === 'hash');
  if (compat) httpError(409, compat);
  const r = await env.DB.prepare('INSERT INTO storm (bot_id, question, answer, qvec, norm, dims, active, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
    .bind(bot.id, q.slice(0, 300), a.slice(0, 1500), embed.items[0].vecB64, embed.items[0].norm, embed.dims, 'manual', nowIso()).run();
  invalidateCache(bot.id, 'storm');
  return { id: r.meta.last_row_id, backend: embed.backend };
}

export async function promoteUnknown(env, bot, providerRow, messageId, answer) {
  const msg = await env.DB.prepare('SELECT id, content, promoted FROM messages WHERE id = ? AND bot_id = ? AND role = ?')
    .bind(messageId, bot.id, 'user').first();
  if (!msg) httpError(404, 'Question not found.');
  if (msg.promoted) httpError(409, 'This question was already promoted.');
  if (!answer || !String(answer).trim()) {
    httpError(400, 'Write the correct answer first (the "Draft with LLM" button needs a configured provider).');
  }
  const res = await addStormEntry(env, bot, providerRow, { question: msg.content, answer });
  await env.DB.prepare('UPDATE messages SET promoted = 1 WHERE id = ?').bind(messageId).run();
  return res;
}
