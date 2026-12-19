// SNAP v2 control plane — Worker entry point: dashboard API + SPA assets.
// The dashboard build (packages/dashboard → control/public/app) is served by
// the free static-asset layer; only /api/* hits the Worker.

import { ensureSchema } from './db.js';
import { json, parseCookies, HttpError } from '../../shared/src/util.js';
import * as acct from './routes/account.js';
import * as dep from './routes/deploy.js';
import * as px from './routes/proxy.js';
import { validSession } from './auth.js';

const routes = [];

function route(method, pattern, handler, opts = {}) {
  routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, opts });
}

function matchPath(patternParts, segs) {
  const params = {};
  for (let i = 0; i < patternParts.length; i++) {
    const p = patternParts[i];
    if (p.startsWith('*')) {
      // wildcard tail: capture the remaining segments joined by '/'
      try { params[p.slice(1)] = segs.slice(i).map((s) => decodeURIComponent(s)).join('/'); }
      catch { params[p.slice(1)] = segs.slice(i).join('/'); }
      return params;
    }
    if (i >= segs.length) return null;
    if (p.startsWith(':')) {
      try { params[p.slice(1)] = decodeURIComponent(segs[i]); }
      catch { params[p.slice(1)] = segs[i]; }
    } else if (p !== segs[i]) {
      return null;
    }
  }
  if (patternParts.length !== segs.length) return null;
  return params;
}

// account
route('POST', 'api/auth/signup', acct.signup, { public: true });
route('POST', 'api/auth/login', acct.login, { public: true });
route('POST', 'api/auth/logout', acct.logout, { public: true });
route('GET', 'api/auth/me', async (request, env) => acct.me(request, env), { public: true });
route('POST', 'api/auth/password', acct.passwordChange);
route('POST', 'api/workspaces', acct.createWorkspace);
route('POST', 'api/workspaces/join', acct.joinWorkspace);
route('GET', 'api/workspaces/:workspaceId/members', acct.membersList);
route('DELETE', 'api/workspaces/:workspaceId/members/:userId', acct.membersRemove);

// deployments (bots) + deploy service
route('POST', 'api/workspaces/:workspaceId/deployments', dep.createDraft);
route('GET', 'api/workspaces/:workspaceId/deployments', dep.listDeployments);
route('GET', 'api/workspaces/:workspaceId/deployments/:deploymentId', dep.getDeployment);
route('DELETE', 'api/workspaces/:workspaceId/deployments/:deploymentId', dep.deleteDeployment);
route('POST', 'api/workspaces/:workspaceId/deployments/:deploymentId/deploy', dep.deployNow);
route('POST', 'api/workspaces/:workspaceId/deployments/:deploymentId/redeploy', dep.redeploy);
route('POST', 'api/workspaces/:workspaceId/deployments/:deploymentId/health', dep.healthCheck);

// runtime proxy: everything under /runtime/... goes to the tenant runtime
route('GET', 'api/workspaces/:workspaceId/deployments/:deploymentId/runtime/*path', px.runtimeProxy);
route('PUT', 'api/workspaces/:workspaceId/deployments/:deploymentId/runtime/*path', px.runtimeProxy);
route('POST', 'api/workspaces/:workspaceId/deployments/:deploymentId/runtime/*path', px.runtimeProxy);
route('PATCH', 'api/workspaces/:workspaceId/deployments/:deploymentId/runtime/*path', px.runtimeProxy);
route('DELETE', 'api/workspaces/:workspaceId/deployments/:deploymentId/runtime/*path', px.runtimeProxy);

// usage
route('GET', 'api/workspaces/:workspaceId/usage', px.usageGet);
route('POST', 'api/runtime/report', px.runtimeReport, { public: true });

export default {
  async fetch(request, env, ctx) {
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/+|\/+$/g, '');

      if (request.method === 'OPTIONS' && path.startsWith('api/')) {
        return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Credentials': 'true',
        } });
      }

      if (path.startsWith('api/') || path.startsWith('api2/')) {
        for (const r of routes) {
          if (r.method !== request.method) continue;
          const params = matchPath(r.parts, path.split('/'));
          if (!params) continue;

          // session guard: attach the user for protected routes
          if (!r.opts.public) {
            const cookies = parseCookies(request);
            const user = await validSession(env, cookies.snap_ctrl);
            if (!user) return json({ ok: false, error: 'Not signed in.' }, { status: 401 });
            request.user = user;
          }
          // CSRF: same-origin check for cookie-authenticated writes
          if (!r.opts.public && !['GET', 'HEAD'].includes(request.method)) {
            const origin = request.headers.get('Origin');
            if (origin) {
              try { if (new URL(origin).host !== url.host) return json({ ok: false, error: 'Origin not allowed.' }, { status: 403 }); }
              catch { return json({ ok: false, error: 'Origin not allowed.' }, { status: 403 }); }
            }
          }
          return await r.handler(request, env, ctx, params, url);
        }
        return json({ ok: false, error: 'Not found.' }, { status: 404 });
      }

      // SPA assets (dashboard). Unknown paths → index.html (client routing).
      const asset = await env.ASSETS.fetch(new URL(request.url));
      if (asset.status !== 404) return asset;
      return env.ASSETS.fetch(new URL('/index.html', request.url));
    } catch (e) {
      if (e instanceof HttpError) {
        return json({ ok: false, error: e.message, ...e.extra }, { status: e.status });
      }
      console.error('Unhandled control error:', e && (e.stack || e));
      return json({ ok: false, error: 'Internal error.', detail: String((e && e.message) || e).slice(0, 300) }, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const pulled = await px.pullAllUsage(env);
    console.log('[control cron] usage pulled from', pulled, 'deployments');
  },
};
