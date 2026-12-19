// SNAP v2 — Cloudflare Workflows (included in the free plan): the background
// engines for file ingestion and site crawling. Heavy work runs in steps with
// per-step retry, so the 10 ms free-tier CPU wall applies per step, not to the
// whole job — this is what removes v1's size limits (plan §4.2).

import { WorkflowEntrypoint } from './wf-base.js';
import { nowIso } from '../../shared/src/util.js';
import { extractFile } from './extract.js';
import { ingestExtracted, parseBot, resolveEmbeddingProvider } from './ingest-core.js';
import { buildCrawlList, ingestCrawledPage } from './crawl-core.js';

const MAX_RETRIES = 2;

// IngestWorkflow: R2 object → extract → chunk → embed → store.
// payload: { botId, fileId }
export class IngestWorkflow extends WorkflowEntrypoint {
  async run(event, step, ctx) {
    const { botId, fileId } = event.payload;
    const env = this.env;
    const fail = async (error) => {
      await step.do('mark-failed', async () => {
        await env.DB.prepare("UPDATE files SET status = 'failed', error = ? WHERE id = ?").bind(String(error).slice(0, 500), fileId).run();
      });
    };

    try {
      const meta = await step.do('load-file', async () => {
        const f = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(fileId).first();
        if (!f) throw new Error('File record not found: ' + fileId);
        return f;
      }, { retries: MAX_RETRIES });

      const botRow = await step.do('load-bot', async () => {
        const b = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(botId).first();
        if (!b) throw new Error('Bot not found: ' + botId);
        return parseBot(b);
      }, { retries: MAX_RETRIES });

      const bytes = await step.do('read-r2', async () => {
        const obj = await env.FILES.get(meta.r2_key);
        if (!obj) throw new Error('R2 object not found: ' + meta.r2_key);
        const buf = await obj.arrayBuffer();
        return Array.from(new Uint8Array(buf)); // steps must be serializable
      }, { retries: MAX_RETRIES });

      const extraction = await step.do('extract', async () => {
        const r = await extractFile(env, meta.name, meta.mime, new Uint8Array(bytes));
        return { text: r.text, engine: r.engine, error: r.error || null };
      }, { retries: MAX_RETRIES });

      if (extraction.error || !extraction.text.trim()) {
        await fail(extraction.error || 'Extraction produced no text.');
        return;
      }

      const docId = await step.do('create-doc', async () => {
        const docId = crypto.randomUUID();
        const now = nowIso();
        await env.DB.prepare(
          `INSERT INTO docs (id, bot_id, name, source_type, source_ref, status, chunk_count, bytes, r2_key, job_id, created_at, updated_at)
           VALUES (?, ?, ?, 'file', ?, 'extracting', 0, ?, ?, ?, ?, ?)`
        ).bind(docId, botId, meta.name, meta.name, bytes.length, meta.r2_key, fileId, now, now).run();
        await env.DB.prepare("UPDATE files SET status = 'extracted', doc_id = ? WHERE id = ?").bind(docId, fileId).run();
        return docId;
      }, { retries: MAX_RETRIES });

      const result = await step.do('ingest', async () => {
        const pr = await resolveEmbeddingProvider(env, botRow);
        const r = await ingestExtracted(env, botRow, pr, {
          docId,
          botId,
          name: meta.name,
          sourceType: 'file',
          sourceRef: meta.name,
          text: extraction.text,
          r2Key: meta.r2_key,
          jobId: fileId,
          bytes: bytes.length,
        });
        return r;
      }, { retries: MAX_RETRIES });

      await step.do('finish', async () => {
        await env.DB.prepare("UPDATE docs SET status = 'ready', chunk_count = ?, updated_at = ? WHERE id = ?")
          .bind(result.chunks, nowIso(), docId).run();
        await env.DB.prepare("UPDATE files SET status = 'ready', doc_id = ? WHERE id = ?").bind(docId, fileId).run();
      }, { retries: MAX_RETRIES });
    } catch (e) {
      await fail(String((e && e.message) || e));
    }
  }
}

// CrawlWorkflow: root/sitemap → URL list → per-page crawl+ingest steps.
// payload: { botId, jobId }
export class CrawlWorkflow extends WorkflowEntrypoint {
  async run(event, step, ctx) {
    const { botId, jobId } = event.payload;
    const env = this.env;

    try {
      const job = await step.do('load-job', async () => {
        const j = await env.DB.prepare('SELECT * FROM crawl_jobs WHERE id = ?').bind(jobId).first();
        if (!j) throw new Error('Crawl job not found: ' + jobId);
        return j;
      }, { retries: MAX_RETRIES });

      const botRow = await step.do('load-bot', async () => {
        const b = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(botId).first();
        if (!b) throw new Error('Bot not found: ' + botId);
        return parseBot(b);
      }, { retries: MAX_RETRIES });

      const list = await step.do('build-url-list', async () => {
        return buildCrawlList(job.root, { maxPages: job.max_pages });
      }, { retries: MAX_RETRIES });

      await step.do('save-list', async () => {
        await env.DB.prepare('UPDATE crawl_jobs SET status = ? WHERE id = ?')
          .bind('running', jobId).run();
      });

      const urls = (list.urls || []).slice(0, Math.min(job.max_pages || 200, 250));
      let done = 0, okCount = 0, failCount = 0, skipCount = 0;

      for (const url of urls) {
        const r = await step.do('page:' + url.slice(0, 180), async () => {
          try {
            const { crawlPage } = await import('../../shared/src/htmlmd.js');
            const page = await crawlPage(url);
            const pr = await resolveEmbeddingProvider(env, botRow);
            const res = await ingestCrawledPage(env, botRow, pr, {
              jobId, url: page.url, title: page.title, text: page.text,
            });
            return { skipped: !!res.skipped, chunks: res.chunks || 0 };
          } catch (e) {
            return { failed: true, error: String((e && e.message) || e).slice(0, 200) };
          }
        }, { retries: 1 });

        done++;
        if (r.failed) failCount++;
        else if (r.skipped) skipCount++;
        else okCount++;

        // Batch the counters (one write per 10 pages keeps D1 writes low).
        if (done % 10 === 0 || done === urls.length) {
          await step.do('progress:' + done, async () => {
            await env.DB.prepare(
              'UPDATE crawl_jobs SET pages_done = ?, pages_ok = ?, pages_failed = ? WHERE id = ?'
            ).bind(done, okCount, failCount, jobId).run();
          });
        }
      }

      await step.do('finish', async () => {
        await env.DB.prepare(
          `UPDATE crawl_jobs SET status = 'done', pages_done = ?, pages_ok = ?, pages_failed = ?, finished_at = ?, next_run_at = ? WHERE id = ?`
        ).bind(done, okCount, failCount, nowIso(), nextRunAt(botRow), jobId).run();
      });
    } catch (e) {
      await step.do('mark-job-failed', async () => {
        await env.DB.prepare("UPDATE crawl_jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
          .bind(String((e && e.message) || e).slice(0, 500), nowIso(), jobId).run();
      });
    }
  }
}

function nextRunAt(botRow) {
  const hours = Number(botRow && botRow.crawl_interval_hours) || 0;
  if (!hours) return null;
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}
