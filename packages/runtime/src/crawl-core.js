// SNAP v2 — sitemap-first crawler. Used by CrawlWorkflow steps (and directly
// by small admin crawls). Strategy per plan §Phase 1:
//   1. if the root is a sitemap → take up to maxPages URLs;
//   2. else try robots.txt Sitemap: lines → first sitemap → URL list;
//   3. else bounded same-host BFS from the root page.
// Pages already ingested (same URL + unchanged hash) are skipped on re-crawls
// so scheduled refreshes only index what changed.

import { newId, nowIso, sha256Hex, httpError } from '../../shared/src/util.js';
import { crawlPage, parseSitemap, parseRobotsSitemaps, sameHost } from '../../shared/src/htmlmd.js';
import { chunkText } from '../../shared/src/chunker.js';
import { embedMany } from '../../shared/src/embeddings.js';
import { invalidateCache } from '../../shared/src/retrieval.js';
import { vectorizeUpsert, vectorizeAvailable } from './store.js';
import { mirrorDocVectors } from './ingest-core.js';

export const CRAWL_PAGE_BUDGET = 200; // default per job

// Build the URL list for a crawl job. stepFn(url) fetches via Workflow steps.
export async function buildCrawlList(root, { maxPages = CRAWL_PAGE_BUDGET, fetchText } = {}) {
  const get = fetchText || (async (u) => {
    const r = await fetchWithTimeoutDefault(u);
    return { status: r.status, text: await r.text() };
  });

  const isSitemapUrl = /sitemap.*\.xml(\.gz)?$/i.test(root) || root.endsWith('.xml');
  if (isSitemapUrl) {
    const r = await get(root);
    if (r.status !== 200) throw new Error(`Sitemap fetch failed with HTTP ${r.status}`);
    const parsed = parseSitemap(r.text, maxPages);
    if (parsed.kind === 'index' && parsed.urls.length) {
      // sitemap index: descend into the first nested sitemap
      const sub = await get(parsed.urls[0]);
      const inner = parseSitemap(sub.text, maxPages);
      return { urls: inner.urls.slice(0, maxPages), via: 'sitemap-index' };
    }
    return { urls: parsed.urls.slice(0, maxPages), via: 'sitemap' };
  }

  // Try robots.txt first (free: one request).
  try {
    const origin = new URL(root).origin;
    const rr = await get(origin + '/robots.txt');
    if (rr.status === 200) {
      const smaps = parseRobotsSitemaps(rr.text);
      if (smaps.length) {
        const sr = await get(smaps[0]);
        if (sr.status === 200) {
          const parsed = parseSitemap(sr.text, maxPages);
          if (parsed.urls.length) return { urls: parsed.urls.slice(0, maxPages), via: 'robots-sitemap' };
        }
      }
    }
  } catch { /* no robots.txt → BFS */ }

  // BFS fallback from the root page.
  const urls = [];
  const seen = new Set();
  const queue = [root];
  while (queue.length && urls.length < maxPages) {
    const u = queue.shift();
    if (seen.has(u)) continue;
    seen.add(u);
    urls.push(u);
    try {
      const page = await crawlPage(u);
      for (const link of (page.links || []).slice(0, 40)) {
        if (!seen.has(link) && sameHost(link, root)) queue.push(link);
      }
    } catch { /* page unreachable — the step loop handles the failure */ }
  }
  return { urls, via: 'bfs' };
}

async function fetchWithTimeoutDefault(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    return await fetch(url, { headers: { 'User-Agent': 'SNAP-chatbot/2.0 (+knowledge-ingest)' }, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// Ingest one crawled page (called from a Workflow step or sync path).
// Re-crawl optimization: skip if content hash unchanged for the same URL.
export async function ingestCrawledPage(env, bot, providerRow, { jobId, url, title, text }) {
  if (!text || !String(text).trim()) return { skipped: true, reason: 'empty' };
  const hash = await sha256Hex(String(text));
  const prev = await env.DB.prepare(
    "SELECT d.id FROM docs d WHERE d.bot_id = ? AND d.source_type = 'url' AND d.source_ref = ? AND d.status = 'ready'"
  ).bind(bot.id, url).first();
  if (prev) {
    // Chunker is deterministic: same input → same first chunk. Compare hashes.
    const firstChunk = await env.DB.prepare(
      'SELECT text FROM chunks WHERE doc_id = ? ORDER BY id LIMIT 1'
    ).bind(prev.id).first();
    if (firstChunk) {
      const fresh = chunkText(String(text), { maxPieces: 1 })[0];
      if (fresh && (await sha256Hex(fresh.text)) === (await sha256Hex(firstChunk.text))) {
        return { skipped: true, reason: 'unchanged', docId: prev.id };
      }
    }
    // Content changed → replace the document.
    await env.DB.prepare('DELETE FROM chunks WHERE bot_id = ? AND doc_id = ?').bind(bot.id, prev.id).run();
    await env.DB.prepare('DELETE FROM docs WHERE id = ?').bind(prev.id).run();
  }

  const pieces = chunkText(String(text), { maxPieces: 800 });
  if (!pieces.length) return { skipped: true, reason: 'no chunks' };
  const embed = await embedMany(env, bot, pieces.map((p) => p.text), providerRow);
  const docId = newId();
  const created = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO docs (id, bot_id, name, source_type, source_ref, status, chunk_count, bytes, job_id, created_at, updated_at)
       VALUES (?, ?, ?, 'url', ?, 'ready', ?, ?, ?, ?, ?)`
    ).bind(docId, bot.id, title || url, url, pieces.length, String(text).length, jobId || null, created, created),
    ...pieces.map((p, i) => env.DB.prepare(
      'INSERT INTO chunks (bot_id, doc_id, ord, title, url, text, vec, norm, dims, vidx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(bot.id, docId, i, p.title || title || null, url, p.text,
      embed.items[i].vecB64, embed.items[i].norm, embed.items[i].dims,
      vectorizeAvailable(env, embed.dims) ? 1 : 0)),
  ]);
  if (vectorizeAvailable(env, embed.dims)) {
    try { await mirrorDocVectors(env, bot, docId); } catch { /* best-effort */ }
  }
  invalidateCache(bot.id, 'chunks');
  return { docId, chunks: pieces.length, url };
}

// Create a crawl job row + start the workflow. Returns { jobId }.
export async function startCrawlJob(env, bot, kind, root, maxPages) {
  if (!root || !/^https?:\/\//i.test(String(root))) httpError(400, 'A valid http(s) URL is required.');
  const jobId = newId();
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO crawl_jobs (id, bot_id, kind, root, max_pages, status, created_at, started_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`
  ).bind(jobId, bot.id, kind, String(root), Math.max(1, Math.min(500, Number(maxPages) || CRAWL_PAGE_BUDGET)), now, now).run();
  return { jobId };
}
