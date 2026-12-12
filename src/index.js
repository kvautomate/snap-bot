// SNAP — Worker entry point and router.
//
// Static assets (landing page, dashboard, widget.js, chat page) are served
// directly by Cloudflare's asset layer — the Worker only sees requests that
// do NOT match a file in /public (i.e. /api/* and /chat/*), which keeps asset
// requests free and unlimited.

import { ensureSchema } from './db.js';
import { validSession, originAllowed } from './auth.js';
import { json, corsOptions, parseCookies, HttpError } from './util.js';
import { publicBot, publicChat, publicLead, preflight } from './routes/chat.js';
import * as wa from './routes/whatsapp.js';
import * as admin from './routes/admin.js';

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
route('GET', 'api/public/bots/:id', publicBot, { public: true });
route('POST', 'api/public/chat', publicChat, { public: true });
route('POST', 'api/public/lead', publicLead, { public: true });

// --- WhatsApp webhook ---
route('GET', 'api/whatsapp', wa.verify, { public: true });
route('POST', 'api/whatsapp', wa.inbound, { public: true });

// --- admin: open routes (no session yet) ---
route('GET', 'api/admin/state', admin.state, { open: true });
route('POST', 'api/admin/setup', admin.setup, { open: true });
route('POST', 'api/admin/login', admin.login, { open: true });

// --- admin: session-protected ---
route('POST', 'api/admin/logout', admin.logout);
route('POST', 'api/admin/password', admin.password);
route('GET', 'api/admin/bots', admin.botsList);
route('POST', 'api/admin/bots', admin.botsCreate);
route('GET', 'api/admin/bots/:id', admin.botGet);
route('PATCH', 'api/admin/bots/:id', admin.botPatch);
route('DELETE', 'api/admin/bots/:id', admin.botDelete);
route('GET', 'api/admin/bots/:id/export', admin.botExport);
route('GET', 'api/admin/bots/:id/docs', admin.docsList);
route('POST', 'api/admin/bots/:id/ingest', admin.ingest);
route('POST', 'api/admin/bots/:id/reindex', admin.reindex);
route('DELETE', 'api/admin/docs/:id', admin.docDelete);
route('GET', 'api/admin/bots/:id/storm', admin.stormList);
route('POST', 'api/admin/bots/:id/storm', admin.stormCreate);
route('PATCH', 'api/admin/storm/:id', admin.stormPatch);
route('DELETE', 'api/admin/storm/:id', admin.stormDelete);
route('POST', 'api/admin/bots/:id/try', admin.tryQuestion);
route('POST', 'api/admin/storm/draft', admin.stormDraft);
route('POST', 'api/admin/storm/promote', admin.stormPromote);
route('GET', 'api/admin/bots/:id/connectors', admin.connectorsList);
route('POST', 'api/admin/bots/:id/connectors', admin.connectorsCreate);
route('PATCH', 'api/admin/connectors/:id', admin.connectorPatch);
route('DELETE', 'api/admin/connectors/:id', admin.connectorDelete);
route('POST', 'api/admin/connectors/:id/test', admin.connectorTestRoute);
route('GET', 'api/admin/providers', admin.providersList);
route('POST', 'api/admin/providers', admin.providersCreate);
route('PATCH', 'api/admin/providers/:id', admin.providerPatch);
route('DELETE', 'api/admin/providers/:id', admin.providerDelete);
route('POST', 'api/admin/providers/:id/test', admin.providerTest);
route('GET', 'api/admin/health', admin.health);
route('GET', 'api/admin/conversations', admin.conversations);
route('GET', 'api/admin/unknown', admin.unknown);
route('GET', 'api/admin/leads', admin.leads);
route('GET', 'api/admin/leads/export', admin.leadsExport);
route('GET', 'api/admin/usage', admin.usage);
route('GET', 'api/admin/whatsapp', admin.whatsappGet);
route('POST', 'api/admin/whatsapp', admin.whatsappSet);
route('DELETE', 'api/admin/whatsapp', admin.whatsappClear);
route('GET', 'api/admin/settings', admin.settingsGet);
route('POST', 'api/admin/settings', admin.settingsSet);
route('POST', 'api/admin/maintenance', admin.maintenance);

// --- trial chat page: /chat/{botId} serves the standalone chat UI ---
route('GET', 'chat/:id', async (request, env, ctx, params) => {
  const asset = await env.ASSETS.fetch(new URL('/chat.html', request.url));
  return asset;
}, { public: true });

export default {
  async fetch(request, env, ctx) {
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/+|\/+$/g, '');

      if (request.method === 'OPTIONS' && path.startsWith('api/')) return preflight();

      for (const r of routes) {
        if (r.method !== request.method) continue;
        const params = matchPath(r.parts, path.split('/'));
        if (!params) continue;

        // CSRF guard: browsers always attach Origin on cross-site POSTs.
        // The public widget API is CORS-* by design, so it is exempt.
        const isPublic = !!r.opts.public;
        if (!isPublic && request.method !== 'GET' && !originAllowed(request, url)) {
          return json({ ok: false, error: 'Request origin not allowed.' }, { status: 403 });
        }

        // Admin auth gate (open routes run before setup/login exist).
        if (!r.opts.open && !isPublic) {
          const cookies = parseCookies(request);
          if (!(await validSession(env, cookies.snap_session))) {
            return json({ ok: false, error: 'Not signed in.' }, { status: 401 });
          }
        }

        return await r.handler(request, env, ctx, params, url);
      }

      return json({ ok: false, error: 'Not found.' }, { status: 404 });
    } catch (e) {
      if (e instanceof HttpError) {
        return json({ ok: false, error: e.message, ...e.extra }, { status: e.status });
      }
      console.error('Unhandled error:', e && (e.stack || e));
      return json({ ok: false, error: 'Internal error.', detail: String((e && e.message) || e).slice(0, 300) }, { status: 500 });
    }
  },
};
