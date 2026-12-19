// SNAP v2 runtime — Worker entry point, router and scheduled handler.
//
// Static assets (widget.js, chat page, landing) are served by Cloudflare's
// asset layer — the Worker only sees /api/* routes, which keeps asset requests
// free and unlimited (same architecture as v1).

import { ensureSchema } from './db.js';
import { requireAdmin } from './auth.js';
import { json, corsOptions, HttpError, sha256Hex, nowIso } from '../../shared/src/util.js';
import { parseBot } from './ingest-core.js';
import { IngestWorkflow, CrawlWorkflow } from './workflows.js';
import * as pub from './routes/public.js';
import * as admin from './routes/admin.js';
import * as ch from './routes/channels.js';

// Workflows must be exported from the entrypoint (wrangler requirement).
export { IngestWorkflow, CrawlWorkflow };

const routes = [];

function route(method, pattern, handler, opts = {}) {
  routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, opts });
}

function matchPath(patternParts, segs) {
  if (patternParts.length !== segs.length) return null;
  const params = {};
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) {
      try { params[patternParts[i].slice(1)] = decodeURIComponent(segs[i]); }
      catch { params[patternParts[i].slice(1)] = segs[i]; }
    } else if (patternParts[i] !== segs[i]) {
      return null;
    }
  }
  return params;
}

// --- public (widget) API ---
route('GET', 'api/public/bots/:id', pub.publicBot, { public: true });
route('POST', 'api/public/chat', pub.publicChat, { public: true });
route('POST', 'api/public/lead', pub.publicLead, { public: true });
route('GET', 'api/health', pub.health, { public: true });

// --- channel webhooks ---
route('GET', 'api/channel/whatsapp', ch.whatsappVerify, { public: true });
route('POST', 'api/channel/whatsapp', ch.whatsappInbound, { public: true });
route('POST', 'api/channel/telegram', ch.telegramWebhook, { public: true });
route('POST', 'api/channel/slack', ch.slackWebhook, { public: true });
route('POST', 'api/channel/discord', ch.discordWebhook, { public: true });
route('GET', 'api/channel/messenger', ch.messengerVerify, { public: true });
route('POST', 'api/channel/messenger', ch.messengerWebhook, { public: true });

// --- admin API (Bearer ADMIN_TOKEN) ---
route('GET', 'api/admin/state', admin.state);
route('GET', 'api/admin/bots', admin.botsList);
route('POST', 'api/admin/bots', admin.botsCreate);
route('GET', 'api/admin/bots/:id', admin.botGet);
route('PATCH', 'api/admin/bots/:id', admin.botPatch);
route('DELETE', 'api/admin/bots/:id', admin.botDelete);
route('POST', 'api/admin/bots/:id/flow', admin.botFlowSave);
route('GET', 'api/admin/bots/:id/docs', admin.docsList);
route('POST', 'api/admin/bots/:id/ingest', admin.ingestText);
route('POST', 'api/admin/bots/:id/crawl', admin.ingestUrl);
route('PUT', 'api/admin/bots/:id/files', admin.fileUpload);
route('DELETE', 'api/admin/bots/:id/docs/:docId', admin.docDelete);
route('POST', 'api/admin/bots/:id/reindex', admin.reindex);
route('GET', 'api/admin/bots/:id/storm', admin.stormList);
route('POST', 'api/admin/bots/:id/storm', admin.stormCreate);
route('PATCH', 'api/admin/storm/:id', admin.stormPatch);
route('DELETE', 'api/admin/storm/:id', admin.stormDelete);
route('POST', 'api/admin/storm/draft', admin.stormDraft);
route('POST', 'api/admin/storm/promote', admin.stormPromote);
route('GET', 'api/admin/bots/:id/connections', admin.connectionsList);
route('POST', 'api/admin/bots/:id/connections', admin.connectionsCreate);
route('PATCH', 'api/admin/connections/:id', admin.connectionPatch);
route('DELETE', 'api/admin/connections/:id', admin.connectionDelete);
route('POST', 'api/admin/connections/:id/test', admin.connectionTest);
route('POST', 'api/admin/bots/:id/named-queries', admin.namedQueryCreate);
route('PATCH', 'api/admin/named-queries/:id', admin.namedQueryPatch);
route('DELETE', 'api/admin/named-queries/:id', admin.namedQueryDelete);
route('POST', 'api/admin/named-queries/:id/test', admin.namedQueryTest);
route('GET', 'api/admin/providers', admin.providersList);
route('POST', 'api/admin/providers', admin.providersCreate);
route('PATCH', 'api/admin/providers/:id', admin.providerPatch);
route('DELETE', 'api/admin/providers/:id', admin.providerDelete);
route('POST', 'api/admin/providers/:id/test', admin.providerTest);
route('GET', 'api/admin/channels', admin.channelsGet);
route('POST', 'api/admin/channels', admin.channelsSet);
route('POST', 'api/admin/email', admin.emailSet);
route('POST', 'api/admin/bots/:id/try', admin.tryQuestion);
route('GET', 'api/admin/bots/:id/conversations', admin.conversationsList);
route('GET', 'api/admin/bots/:id/messages', admin.conversationMessages);
route('GET', 'api/admin/bots/:id/unknown', admin.unknownList);
route('GET', 'api/admin/bots/:id/leads', admin.leadsList);
route('GET', 'api/admin/bots/:id/leads/export', admin.leadsExport);
route('GET', 'api/admin/usage', admin.usageGet);
route('POST', 'api/admin/bots/:id/benchmark', admin.benchmarkRun);

// Standalone chat page: /chat/{botId}
route('GET', 'chat/:id', async (request, env) => {
  return env.ASSETS.fetch(new URL('/chat.html', request.url));
}, { public: true });

// /chat (no id) — jump straight into the first active bot, like v1.
route('GET', 'chat', async (request, env) => {
  const row = await env.DB.prepare('SELECT id FROM bots WHERE COALESCE(active, 1) = 1 ORDER BY rowid LIMIT 1').first();
  if (!row) {
    return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;display:grid;place-items:center;min-height:80vh;text-align:center;color:#334"><div><h2 style="margin:0 0 8px">No bot is live yet</h2><p style="margin:0;color:#667">Open the dashboard, create a bot and add knowledge — then this page becomes its chat.</p><p style="margin-top:18px"><a href="/" style="color:#2563eb">Open the dashboard →</a></p></div>', { headers: { 'Content-Type': 'text/html; charset=utf-8' }, status: 404 });
  }
  return Response.redirect(new URL('/chat/' + row.id, request.url).toString(), 302);
}, { public: true });

export default {
  async fetch(request, env, ctx) {
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/+|\/+$/g, '');

      // The bot builder IS the app (n8n-style): the root URL, /dashboard/* and
      // all control-plane API namespaces (auth/workspaces/runtime/deploy) are
      // proxied to the dashboard worker via the service binding, so EVERYTHING
      // keeps living on this one link. Runtime-owned namespaces (api/public,
      // api/admin, api/health) stay local.
      const controlApi = ['api/auth', 'api/workspaces', 'api/runtime', 'api/deploy', 'api/billing']
        .some((ns) => path === ns || path.startsWith(ns + '/'));
      if (env.DASHBOARD && (path === '' || controlApi || path === 'dashboard' || path.startsWith('dashboard/') || path.startsWith('assets/'))) {
        const dashUrl = new URL(request.url);
        if (path === 'dashboard') dashUrl.pathname = '/';
        else if (path.startsWith('dashboard/')) dashUrl.pathname = url.pathname.slice('/dashboard'.length) || '/';
        else if (path === '' || path.startsWith('assets/')) dashUrl.pathname = url.pathname;
        return env.DASHBOARD.fetch(new Request(dashUrl, request));
      }

      if (request.method === 'OPTIONS' && path.startsWith('api/')) return corsOptions();

      for (const r of routes) {
        if (r.method !== request.method) continue;
        const params = matchPath(r.parts, path.split('/'));
        if (!params) continue;

        if (!r.opts.public) {
          if (!(await requireAdmin(request, env))) {
            return json({ ok: false, error: 'Unauthorized — admin token required.' }, { status: 401 });
          }
        }
        return await r.handler(request, env, ctx, params, url);
      }

      if (path.startsWith('api/')) return json({ ok: false, error: 'Not found.' }, { status: 404 });
      return Response.redirect(new URL('/', request.url).toString(), 302);
    } catch (e) {
      if (e instanceof HttpError) {
        return json({ ok: false, error: e.message, ...e.extra }, { status: e.status });
      }
      console.error('Unhandled error:', e && (e.stack || e));
      return json({ ok: false, error: 'Internal error.', detail: String((e && e.message) || e).slice(0, 300) }, { status: 500 });
    }
  },

  // Cron: scheduled re-crawls + daily usage reporting to the control plane.
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    await handleScheduled(env);
  },
};

async function handleScheduled(env) {
  // 1) re-crawls due now
  const bots = await env.DB.prepare(
    'SELECT id, crawl_interval_hours, crawl_root FROM bots WHERE active = 1 AND crawl_interval_hours > 0 AND crawl_root IS NOT NULL'
  ).all();
  for (const b of bots.results) {
    const last = await env.DB.prepare(
      "SELECT finished_at, next_run_at, status FROM crawl_jobs WHERE bot_id = ? ORDER BY created_at DESC LIMIT 1"
    ).bind(b.id).first();
    const due = !last || (last.next_run_at && last.next_run_at <= nowIso());
    if (due && env.CRAWL_WORKFLOW) {
      const { startCrawlJob } = await import('./crawl-core.js');
      const bot = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(b.id).first();
      if (bot) {
        const { jobId } = await startCrawlJob(env, parseBot(bot), 'recrawl', b.crawl_root, 500);
        await env.CRAWL_WORKFLOW.create({ params: { botId: b.id, jobId } });
      }
    }
  }

  // 2) daily usage report to the control plane (if this runtime was platform-deployed)
  if (env.CONTROL_REPORT_URL && env.CONTROL_REPORT_SECRET) {
    try {
      const usage = await env.DB.prepare('SELECT * FROM usage ORDER BY day DESC LIMIT 14').all();
      const body = JSON.stringify({ runtime: 'snap-runtime-2.0.0', usage: usage.results });
      const sig = await sha256Hex(body + env.CONTROL_REPORT_SECRET);
      await fetch(env.CONTROL_REPORT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SNAP-Signature': sig },
        body,
      }).catch(() => {});
    } catch { /* reporting is best-effort */ }
  }
}

