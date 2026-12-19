// SNAP v2 — the deploy service. Pushes a fully-configured SNAP runtime into
// ANY Cloudflare account (yours or a client's) using a scoped API token:
//
//   verify token → create D1 + R2 (+ Vectorize on paid) → apply schema →
//   upload the runtime Worker bundle with bindings/secrets → ensure the
//   workers.dev subdomain → health-check → return the embed snippet and
//   channel webhook URLs.
//
// Token scopes required (shown in the dashboard, plan §4.7):
//   Workers Scripts:Edit · D1:Edit · Workers R2 Storage:Edit ·
//   Workers KV Storage:Edit (optional) · Account Settings:Read
//
// The client token is stored encrypted (AES-256-GCM) and never displayed again.
// Redeploy re-uploads the script; uninstall removes the Worker (data purge is
// an explicit second step, so a mistaken click never destroys client data).

import { json, nowIso, newId, randomToken, parseJson, fetchWithTimeout, shortError, splitSqlStatements } from '../../../shared/src/util.js';
import { encryptSecret, decryptSecret, requireMember } from '../auth.js';
import { audit } from '../db.js';
import { RUNTIME_BUNDLE, RUNTIME_SCHEMA_SQL } from '../runtime-bundle.js';

const CF = 'https://api.cloudflare.com/client/v4';

async function cfCall(token, path, opts = {}, ms = 30000) {
  const r = await fetchWithTimeout(CF + path, {
    ...opts,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  }, ms);
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON */ }
  if (!r.ok || j.success === false) {
    const err = (j.errors && j.errors[0] && (j.errors[0].message || j.errors[0].code)) || `HTTP ${r.status}`;
    throw new Error(`Cloudflare API ${path}: ${err}`);
  }
  return j.result;
}

// ---------- draft / list ----------

export async function createDraft(request, env, ctx, params) {
  const body = await request.json().catch(() => ({}));
  const role = await requireMember(env, request.user, params.workspaceId);
  const id = newId();
  const name = String(body.name || 'New bot').replace(/[^A-Za-z0-9-_ ]/g, '').trim().slice(0, 48) || 'New bot';
  await env.DB.prepare(
    `INSERT INTO deployments (id, workspace_id, created_by, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)`
  ).bind(id, params.workspaceId, request.user.id, name, nowIso(), nowIso()).run();
  await audit(env, { workspaceId: params.workspaceId, userId: request.user.id, action: 'deploy.draft', detail: name });
  return json({ ok: true, id });
}

export async function listDeployments(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const rows = await env.DB.prepare(
    `SELECT id, name, status, runtime_url, script_name, subdomain, last_health, health_detail, resources, created_at, updated_at
     FROM deployments WHERE workspace_id = ? ORDER BY created_at DESC`
  ).bind(params.workspaceId).all();
  return json({ ok: true, deployments: rows.results.map((r) => ({ ...r, resources: parseJson(r.resources, {}) })) });
}

export async function getDeployment(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(params.deploymentId, params.workspaceId).first();
  if (!row) return json({ ok: false, error: 'Deployment not found.' }, { status: 404 });
  const resources = parseJson(row.resources, {});
  const embed = row.runtime_url ? {
    script: `<script src="${row.runtime_url}/widget.js" data-bot="${resources.botId || ''}" defer></script>`,
    chatPage: row.runtime_url + '/chat',
    webhooks: {
      whatsapp: row.runtime_url + '/api/channel/whatsapp',
      telegram: row.runtime_url + '/api/channel/telegram',
      slack: row.runtime_url + '/api/channel/slack',
      discord: row.runtime_url + '/api/channel/discord',
      messenger: row.runtime_url + '/api/channel/messenger',
    },
  } : null;
  return json({
    ok: true,
    deployment: { ...row, resources, admin_token_enc: undefined, api_token_enc: undefined, report_secret_enc: undefined },
    embed,
    scopesRequired: [
      'Workers Scripts: Edit', 'D1: Edit', 'Workers R2 Storage: Edit',
      'Workers KV Storage: Edit (optional)', 'Account Settings: Read',
    ],
  });
}

export async function deleteDeployment(request, env, ctx, params) {
  const body = await request.json().catch(() => ({}));
  const role = await requireMember(env, request.user, params.workspaceId);
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(params.deploymentId, params.workspaceId).first();
  if (!row) return json({ ok: false, error: 'Deployment not found.' }, { status: 404 });

  // Remove the Worker script (always). Data purge only with purge=true.
  if (row.account_id && row.script_name) {
    const token = await decryptSecret(env, row.api_token_enc);
    if (token) {
      await cfCall(token, `/accounts/${row.account_id}/workers/scripts/${row.script_name}`, { method: 'DELETE' }).catch(() => {});
    }
    if (body.purge && row.resources) {
      const res = parseJson(row.resources, {});
      if (res.d1Id) await cfCall(token, `/accounts/${row.account_id}/d1/database/${res.d1Id}`, { method: 'DELETE' }).catch(() => {});
      if (res.bucketName) await cfCall(token, `/accounts/${row.account_id}/r2/buckets/${res.bucketName}`, { method: 'DELETE' }).catch(() => {});
      if (res.vectorizeId) await cfCall(token, `/accounts/${row.account_id}/vectorize/v2/indexes/${res.vectorizeId}`, { method: 'DELETE' }).catch(() => {});
    }
  }
  await env.DB.prepare('DELETE FROM deployments WHERE id = ?').bind(row.id).run();
  await audit(env, { workspaceId: params.workspaceId, userId: request.user.id, action: 'deploy.delete', detail: row.name + (body.purge ? ' (purged)' : '') });
  return json({ ok: true });
}

// ---------- the deployment itself ----------

export async function deployNow(request, env, ctx, params) {
  const body = await request.json().catch(() => ({}));
  const role = await requireMember(env, request.user, params.workspaceId);
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(params.deploymentId, params.workspaceId).first();
  if (!row) return json({ ok: false, error: 'Deployment not found.' }, { status: 404 });

  const token = String(body.token || '').trim();
  if (!token) return json({ ok: false, error: 'Paste the client API token first (see the scopes list).' }, { status: 400 });

  const log = [];
  const step = (s, ok, detail) => { log.push({ step: s, ok, detail: String(detail || '').slice(0, 300) }); return detail; };

  try {
    // 1. verify the token
    let verify;
    try {
      verify = await cfCall(token, '/user/tokens/verify', { method: 'GET' }, 20000);
      step('verify-token', true, 'Token is valid (' + (verify.status || 'active') + ')');
    } catch (e) {
      step('verify-token', false, shortError(e));
      throw e;
    }

    // 2. pick the account
    const accounts = await cfCall(token, '/accounts?per_page=5');
    const account = accounts[0];
    if (!account) throw new Error('The token cannot see any account — grant Account Settings: Read.');
    step('pick-account', true, account.name + ' (' + account.id.slice(0, 8) + '…)');

    // 3. create D1 database
    const dbName = 'snap-db-' + row.id.slice(0, 8).toLowerCase();
    const d1 = await cfCall(token, `/accounts/${account.id}/d1/database`, {
      method: 'POST', body: JSON.stringify({ name: dbName }),
    });
    const d1Id = d1.uuid;
    step('create-d1', true, dbName);

    // 4. create R2 bucket
    const bucketName = 'snap-files-' + row.id.slice(0, 8).toLowerCase();
    await cfCall(token, `/accounts/${account.id}/r2/buckets`, {
      method: 'POST', body: JSON.stringify({ name: bucketName }),
    });
    step('create-r2', true, bucketName);

    // 5. optional Vectorize index (free accounts reject → note and continue)
    let vectorizeId = null;
    try {
      const v = await cfCall(token, `/accounts/${account.id}/vectorize/v2/indexes`, {
        method: 'POST',
        body: JSON.stringify({ name: 'snap-index-' + row.id.slice(0, 8).toLowerCase(), config: { dimensions: 384, metric: 'cosine' } }),
      });
      vectorizeId = (v && v.uuid) || (v && v.id) || null;
      step('create-vectorize', true, vectorizeId || 'created');
    } catch (e) {
      step('create-vectorize', false, 'skipped (free plan or unavailable) — D1 retrieval remains active: ' + shortError(e));
    }

    // 6. apply the schema to D1 (the runtime also self-migrates on first boot;
    //    doing it here surfaces schema errors at deploy time)
    let schemaApplied = 0;
    const stmts = splitSqlStatements(RUNTIME_SCHEMA_SQL.replace(/--[^\n]*/g, ''));
    for (const sqlText of stmts) {
      try {
        await cfCall(token, `/accounts/${account.id}/d1/database/${d1Id}/query`, {
          method: 'POST', body: JSON.stringify({ sql: sqlText, params: [] }),
        }, 30000);
        schemaApplied++;
      } catch (e) {
        // Non-fatal: CREATE TRIGGER / VIRTUAL TABLE may race with the runtime's
        // own migration on a redeploy — log and continue.
        step('schema', false, shortError(e));
        break;
      }
    }
    if (schemaApplied) step('apply-schema', true, schemaApplied + ' statements');

    // 7. workers.dev subdomain
    let subdomain = null;
    try {
      const sub = await cfCall(token, `/accounts/${account.id}/workers/subdomain`);
      subdomain = sub && sub.subdomain;
      if (!subdomain) {
        const candidate = ('snap-' + row.name.toLowerCase().replace(/[^a-z0-9]/g, '') + '-' + randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, 'x')).slice(0, 58);
        const created = await cfCall(token, `/accounts/${account.id}/workers/subdomain`, {
          method: 'PUT', body: JSON.stringify({ name: candidate }),
        });
        subdomain = (created && created.name) || candidate;
        step('create-subdomain', true, subdomain + '.workers.dev');
      } else {
        step('subdomain', true, subdomain + '.workers.dev (existing)');
      }
    } catch (e) {
      step('subdomain', false, shortError(e) + ' — continuing, subdomain may already exist');
    }

    // 8. generate secrets and upload the runtime bundle
    const adminToken = randomToken(24);
    const reportSecret = randomToken(16);
    const scriptName = 'snap-' + row.id.slice(0, 10).toLowerCase();
    const botId = newId();
    const bindings = [
      { type: 'd1', name: 'DB', id: d1Id },
      { type: 'r2_bucket', name: 'FILES', bucket_name: bucketName },
      { type: 'ai', name: 'AI' },
      { type: 'secret_text', name: 'ADMIN_TOKEN', text: adminToken },
      { type: 'secret_text', name: 'CONTROL_REPORT_URL', text: 'https://' + (env.CONTROL_PUBLIC_URL || url0(request)) + '/api/runtime/report' },
      { type: 'secret_text', name: 'CONTROL_REPORT_SECRET', text: reportSecret },
    ];
    if (vectorizeId) {
      bindings.push({ type: 'vectorize', name: 'VECTORIZE_INDEX', index_name: 'snap-index-' + row.id.slice(0, 8).toLowerCase() });
      bindings.push({ type: 'plain_text', name: 'VECTORIZE_DIMS', text: '384' });
    }
    const metadata = {
      main_module: 'worker.mjs',
      compatibility_date: '2026-11-01',
      compatibility_flags: ['nodejs_compat'],
      bindings,
      migrations: {},
      observability: { enabled: true },
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('worker.mjs', new Blob([RUNTIME_BUNDLE], { type: 'application/javascript+module' }), 'worker.mjs');
    const up = await fetchWithTimeout(`${CF}/accounts/${account.id}/workers/scripts/${scriptName}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token },
      body: form,
    }, 120000);
    if (!up.ok) {
      const detail = (await up.text()).slice(0, 400);
      step('upload-script', false, detail);
      throw new Error('Worker upload failed: ' + detail);
    }
    step('upload-script', true, scriptName);

    // 9. register workflows (best-effort — the runtime degrades gracefully
    //    without them, using synchronous ingestion)
    for (const wf of [['ingest', 'IngestWorkflow'], ['crawl', 'CrawlWorkflow']]) {
      try {
        await cfCall(token, `/accounts/${account.id}/workflows`, {
          method: 'POST',
          body: JSON.stringify({
            name: scriptName + '-' + wf[0],
            binding: wf[0] === 'ingest' ? 'INGEST_WORKFLOW' : 'CRAWL_WORKFLOW',
            class_name: wf[1],
            script_name: scriptName,
          }),
        });
        step('workflow-' + wf[0], true, 'registered');
      } catch (e) {
        step('workflow-' + wf[0], false, 'skipped: ' + shortError(e));
      }
    }

    // 10. health check
    const runtimeUrl = `https://${scriptName}.${subdomain}.workers.dev`;
    let health = null;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      try {
        const r = await fetchWithTimeout(runtimeUrl + '/api/health', {}, 10000);
        if (r.ok) { health = await r.json(); break; }
      } catch { /* still propagating */ }
    }
    step('health-check', !!(health && health.ok), health && health.ok ? 'runtime is live' : 'no response yet (workers.dev can take a minute — check the Deploy page)');

    // 11. persist
    const resources = { d1Id, d1Name: dbName, bucketName, vectorizeId, botId, scriptName };
    await env.DB.prepare(
      `UPDATE deployments SET status = ?, account_id = ?, script_name = ?, subdomain = ?, runtime_url = ?,
       admin_token_enc = ?, api_token_enc = ?, report_secret_enc = ?, resources = ?, last_health = ?, health_detail = ?, updated_at = ? WHERE id = ?`
    ).bind(
      health && health.ok ? 'live' : 'deployed',
      account.id, scriptName, subdomain, runtimeUrl,
      await encryptSecret(env, adminToken),
      await encryptSecret(env, token),
      await encryptSecret(env, reportSecret),
      JSON.stringify(resources),
      nowIso(),
      health ? JSON.stringify(health) : null,
      nowIso(), row.id
    ).run();
    await audit(env, { workspaceId: params.workspaceId, userId: request.user.id, action: 'deploy.deploy', detail: row.name + ' → ' + runtimeUrl });

    return json({
      ok: true,
      runtimeUrl,
      botId,
      status: health && health.ok ? 'live' : 'deployed',
      log,
      embed: `<script src="${runtimeUrl}/widget.js" data-bot="${botId}" defer></script>`,
    });
  } catch (e) {
    return json({ ok: false, error: shortError(e), log }, { status: 400 });
  }
}

export async function redeploy(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(params.deploymentId, params.workspaceId).first();
  if (!row || !row.api_token_enc) return json({ ok: false, error: 'Nothing to redeploy — run the deployment first.' }, { status: 400 });
  const token = await decryptSecret(env, row.api_token_enc);
  const adminToken = await decryptSecret(env, row.admin_token_enc);
  const resources = parseJson(row.resources, {});
  const res = await uploadBundle(token, row.account_id, row.script_name, resources, adminToken, env, request);
  await env.DB.prepare('UPDATE deployments SET updated_at = ? WHERE id = ?').bind(nowIso(), row.id).run();
  await audit(env, { workspaceId: params.workspaceId, userId: request.user.id, action: 'deploy.redeploy', detail: row.name });
  return res;
}

export async function healthCheck(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const row = await env.DB.prepare('SELECT * FROM deployments WHERE id = ? AND workspace_id = ?')
    .bind(params.deploymentId, params.workspaceId).first();
  if (!row || !row.runtime_url) return json({ ok: false, error: 'Not deployed yet.' }, { status: 400 });
  let detail = null;
  let ok = false;
  try {
    const r = await fetchWithTimeout(row.runtime_url + '/api/health', {}, 10000);
    if (r.ok) { detail = await r.json(); ok = !!detail.ok; }
  } catch (e) { detail = { error: shortError(e) }; }
  await env.DB.prepare('UPDATE deployments SET last_health = ?, health_detail = ? WHERE id = ?')
    .bind(nowIso(), JSON.stringify(detail), row.id).run();
  return json({ ok, detail });
}

async function uploadBundle(token, accountId, scriptName, resources, adminToken, env, request) {
  const bindings = [
    { type: 'd1', name: 'DB', id: resources.d1Id },
    { type: 'r2_bucket', name: 'FILES', bucket_name: resources.bucketName },
    { type: 'ai', name: 'AI' },
    { type: 'secret_text', name: 'ADMIN_TOKEN', text: adminToken },
    { type: 'secret_text', name: 'CONTROL_REPORT_URL', text: 'https://' + (env.CONTROL_PUBLIC_URL || url0(request)) + '/api/runtime/report' },
    { type: 'secret_text', name: 'CONTROL_REPORT_SECRET', text: 'rotate-me' },
  ];
  if (resources.vectorizeId) {
    bindings.push({ type: 'vectorize', name: 'VECTORIZE_INDEX', index_name: resources.vectorizeName || 'snap-index' });
    bindings.push({ type: 'plain_text', name: 'VECTORIZE_DIMS', text: '384' });
  }
  const metadata = {
    main_module: 'worker.mjs',
    compatibility_date: '2026-11-01',
    compatibility_flags: ['nodejs_compat'],
    bindings,
    observability: { enabled: true },
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.mjs', new Blob([RUNTIME_BUNDLE], { type: 'application/javascript+module' }), 'worker.mjs');
  const up = await fetchWithTimeout(`${CF}/accounts/${accountId}/workers/scripts/${scriptName}`, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: form,
  }, 120000);
  if (!up.ok) return json({ ok: false, error: 'Upload failed: ' + (await up.text()).slice(0, 300) }, { status: 400 });
  return json({ ok: true, scriptName });
}

function url0(request) {
  try { return new URL(request.url).host; } catch { return 'localhost:8787'; }
}
