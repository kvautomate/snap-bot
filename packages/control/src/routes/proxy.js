// SNAP v2 control plane — runtime proxy + usage rollups.
//
// Proxy: the dashboard never holds client tokens. Admin calls to a deployed
// runtime are forwarded here with the runtime's ADMIN_TOKEN injected server
// side, so the client token and admin token stay encrypted at rest.
//
// Usage: (a) runtimes push daily aggregates (HMAC-signed), and (b) the control
// cron pulls fresh totals from every deployment as a fallback.

import { json, nowIso, sha256Hex, safeEqualHex, fetchWithTimeout } from '../../../shared/src/util.js';
import { requireMember, decryptSecret } from '../auth.js';
import { audit } from '../db.js';

const PROTECTED_HEADERS = new Set(['authorization', 'cookie', 'host', 'content-length']);

async function getDeployment(env, workspaceId, deploymentId) {
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(deploymentId, workspaceId).first();
  if (!row) return null;
  return row;
}

// /api/workspaces/:workspaceId/deployments/:deploymentId/runtime/* — forward.
export async function runtimeProxy(request, env, ctx, params, url) {
  await requireMember(env, request.user, params.workspaceId);
  const row = await getDeployment(env, params.workspaceId, params.deploymentId);
  if (!row) return json({ ok: false, error: 'Deployment not found.' }, { status: 404 });
  if (!row.runtime_url || !row.admin_token_enc) {
    return json({ ok: false, error: 'This bot is not deployed yet — open the Deploy tab.' }, { status: 409 });
  }
  const adminToken = await decryptSecret(env, row.admin_token_enc);
  const target = row.runtime_url + '/api/admin/' + params.path + (url.search || '');

  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (!PROTECTED_HEADERS.has(k.toLowerCase())) headers.set(k, v);
  }
  headers.set('Authorization', 'Bearer ' + adminToken);

  const init = { method: request.method, headers };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body;
  // subrequest budget note: each proxied call is one subrequest — fine at
  // dashboard scale; heavy loops (reindex) are paginated by the dashboard.
  const upstream = await fetchWithTimeout(target, init, 60000);
  const respHeaders = new Headers(upstream.headers);
  respHeaders.set('X-SNAP-Proxy', 'runtime:' + row.id.slice(0, 8));
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

// POST /api/runtime/report — HMAC-verified usage push from a runtime.
export async function runtimeReport(request, env) {
  const raw = await request.text();
  const sig = request.headers.get('X-SNAP-Signature') || '';
  // find deployment by matching secret hash
  const rows = await env.DB.prepare('SELECT id, workspace_id, report_secret_enc FROM deployments WHERE status IN ("live","deployed")').all();
  for (const row of rows.results) {
    const secret = row.report_secret_enc ? await decryptSecret(env, row.report_secret_enc) : null;
    if (!secret) continue;
    const expected = await sha256Hex(raw + secret);
    if (!safeEqualHex(sig.toLowerCase(), expected)) continue;
    let body = {};
    try { body = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad json' }, { status: 400 }); }
    const usage = Array.isArray(body.usage) ? body.usage : [];
    for (const u of usage) {
      await env.DB.prepare(
        `INSERT INTO usage_daily (workspace_id, deployment_id, day, chats, llm_calls, tool_calls, files, leads)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(deployment_id, day) DO UPDATE SET
           chats = excluded.chats, llm_calls = excluded.llm_calls, tool_calls = excluded.tool_calls,
           files = excluded.files, leads = excluded.leads`
      ).bind(row.workspace_id, row.id, String(u.day || '').slice(0, 10),
        Number(u.chats) || 0, Number(u.llm_calls) || 0, Number(u.tool_calls) || 0,
        Number(u.files) || 0, Number(u.leads) || 0).run();
    }
    await env.DB.prepare('UPDATE deployments SET last_health = ? WHERE id = ?').bind(nowIso(), row.id).run();
    return json({ ok: true, recorded: usage.length });
  }
  return json({ ok: false, error: 'No deployment matched the signature.' }, { status: 401 });
}

// GET /api/workspaces/:id/usage — rollups for the dashboard.
export async function usageGet(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const rows = await env.DB.prepare(
    `SELECT u.day, d.name AS bot, u.chats, u.llm_calls, u.tool_calls, u.files, u.leads
     FROM usage_daily u JOIN deployments d ON d.id = u.deployment_id
     WHERE u.workspace_id = ? ORDER BY u.day DESC LIMIT 120`
  ).bind(params.workspaceId).all();
  const byDay = new Map();
  for (const r of rows.results) {
    const day = byDay.get(r.day) || { day: r.day, chats: 0, llm_calls: 0, tool_calls: 0, files: 0, leads: 0 };
    day.chats += r.chats; day.llm_calls += r.llm_calls; day.tool_calls += r.tool_calls;
    day.files += r.files; day.leads += r.leads;
    byDay.set(r.day, day);
  }
  return json({ ok: true, rows: rows.results, byDay: [...byDay.values()].sort((a, b) => a.day < b.day ? 1 : -1) });
}

// cron: pull usage from all live deployments (fallback for runtimes that
// cannot report) — one subrequest per deployment per day.
export async function pullAllUsage(env) {
  const rows = await env.DB.prepare('SELECT id, workspace_id, runtime_url, admin_token_enc FROM deployments WHERE status IN ("live","deployed")').all();
  let pulled = 0;
  for (const row of rows.results) {
    try {
      const token = row.admin_token_enc ? await decryptSecret(env, row.admin_token_enc) : null;
      if (!token || !row.runtime_url) continue;
      const r = await fetchWithTimeout(row.runtime_url + '/api/admin/usage', {
        headers: { Authorization: 'Bearer ' + token },
      }, 15000);
      if (!r.ok) continue;
      const j = await r.json();
      for (const u of (j.rows || []).slice(0, 14)) {
        await env.DB.prepare(
          `INSERT INTO usage_daily (workspace_id, deployment_id, day, chats, llm_calls, tool_calls, files, leads)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(deployment_id, day) DO UPDATE SET
             chats = MAX(chats, excluded.chats), llm_calls = MAX(llm_calls, excluded.llm_calls),
             tool_calls = MAX(tool_calls, excluded.tool_calls), files = MAX(files, excluded.files),
             leads = MAX(leads, excluded.leads)`
        ).bind(row.workspace_id, row.id, u.day, u.chats || 0, u.llm_calls || 0, u.tool_calls || 0, u.files || 0, u.leads || 0).run();
      }
      pulled++;
      await env.DB.prepare('UPDATE deployments SET last_health = ? WHERE id = ?').bind(nowIso(), row.id).run();
    } catch { /* keep pulling the rest */ }
  }
  return pulled;
}
