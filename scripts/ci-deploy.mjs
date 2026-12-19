#!/usr/bin/env node
// SNAP v2 — CI deployment (runs locally, in GitHub Actions, or anywhere).
//
//   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node scripts/ci-deploy.mjs
//
// Idempotent: reuses existing D1/R2 (including a v1 `snap-db` — its tables are
// upgraded in place by the runtime's migration), creates what is missing,
// patches wrangler.toml ids, sets secrets (only when absent, so values persist),
// deploys the control plane first (the runtime proxies the dashboard to it via
// a service binding), then the runtime, then health-checks both.

import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';

const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const AID = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!TOKEN || !AID) {
  console.error('Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.');
  process.exit(1);
}
const CF = 'https://api.cloudflare.com/client/v4';
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

async function cf(path, opts = {}) {
  const r = await fetch(CF + path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const j = await r.json();
  if (!r.ok || j.success === false) {
    throw new Error(`${path}: ${(j.errors && j.errors[0] && j.errors[0].message) || 'HTTP ' + r.status}`);
  }
  return j.result;
}
async function cfSoft(path, opts = {}) {
  try { return await cf(path, opts); } catch (e) { return { error: String(e.message || e) }; }
}

function sh(cmd, env = {}) {
  execSync(cmd, { stdio: 'inherit', env: { ...process.env, ...env } });
}

const step = (name) => console.log(`\n── ${name} ─────────────────────────────`);

// ---------- resources ----------

step('D1 databases');
async function ensureD1(name) {
  const dbs = await cf(`/accounts/${AID}/d1/database?per_page=50`);
  const found = (dbs || []).find((d) => d.name === name);
  if (found) { console.log(`  ${name}: exists (${found.uuid})`); return found.uuid; }
  const created = await cf(`/accounts/${AID}/d1/database`, { method: 'POST', body: JSON.stringify({ name }) });
  console.log(`  ${name}: created (${created.uuid})`);
  return created.uuid;
}
const runtimeDbId = await ensureD1('snap-db');
const controlDbId = await ensureD1('snap-control');

step('R2 bucket');
async function ensureBucket(preferred, fallback) {
  const r = await cfSoft(`/accounts/${AID}/r2/buckets`);
  const buckets = (r && r.buckets) || [];
  for (const want of [preferred, fallback]) {
    const found = buckets.find((b) => b.name === want);
    if (found) { console.log(`  ${want}: exists`); return want; }
  }
  try {
    await cf(`/accounts/${AID}/r2/buckets`, { method: 'POST', body: JSON.stringify({ name: preferred }) });
    console.log(`  ${preferred}: created`);
    return preferred;
  } catch (e) {
    await cf(`/accounts/${AID}/r2/buckets`, { method: 'POST', body: JSON.stringify({ name: fallback }) });
    console.log(`  ${fallback}: created (preferred name taken)`);
    return fallback;
  }
}
const bucketName = await ensureBucket('snap-docs', 'snap-files-' + randomBytes(3).toString('hex'));

step('wrangler.toml ids');
async function patch(path, fn) {
  let t = await readFile(path, 'utf8');
  const next = fn(t);
  if (next !== t) { await writeFile(path, next); console.log(`  patched ${path}`); }
  else console.log(`  ${path} already up to date`);
}
await patch('packages/runtime/wrangler.toml', (t) => t
  .replaceAll('SETUP_FILLS_THIS', runtimeDbId)
  .replace(/bucket_name = "snap-files"/g, `bucket_name = "${bucketName}"`));
await patch('packages/control/wrangler.toml', (t) => t.replaceAll('SETUP_FILLS_THIS', controlDbId));

step('subdomain');
const sub = (await cf(`/accounts/${AID}/workers/subdomain`)).subdomain;
const runtimeUrl = `https://snap-chatbot.${sub}.workers.dev`;
const controlUrl = `https://snap-control.${sub}.workers.dev`;
console.log(`  runtime:  ${runtimeUrl}\n  control:  ${controlUrl}`);

step('optional Vectorize index');
const vres = await cfSoft(`/accounts/${AID}/vectorize/v2/indexes`, {
  method: 'POST',
  body: JSON.stringify({ name: 'snap-index', config: { dimensions: 384, metric: 'cosine' } }),
});
if (vres && !vres.error) {
  console.log('  snap-index created (384 dims) — binding enabled');
  await patch('packages/runtime/wrangler.toml', (t) => t
    .replace('# [[env.production.vectorize]]', '[[env.production.vectorize]]')
    .replace('# binding = "VECTORIZE_INDEX"', 'binding = "VECTORIZE_INDEX"')
    .replace('# index_name = "snap-index"', 'index_name = "snap-index"'));
} else {
  console.log('  skipped:', String(vres.error || 'unknown').slice(0, 120));
  console.log('  (D1 exact-cosine retrieval stays active — the platform default)');
}

// ---------- deploy control plane ----------

step('deploy control plane (snap-control)');
sh('npx wrangler deploy --config packages/control/wrangler.toml', {
  CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: AID,
});

step('secrets');
async function listSecrets(script) {
  try { return (await cf(`/accounts/${AID}/workers/scripts/${script}/secrets`)) || []; }
  catch { return []; }
}
async function ensureSecret(script, name, value) {
  const existing = (await listSecrets(script)).map((s) => s.name);
  if (existing.includes(name)) { console.log(`  ${script}/${name}: already set`); return; }
  await cf(`/accounts/${AID}/workers/scripts/${script}/secrets`, {
    method: 'PUT',
    body: JSON.stringify({ name, text: value, type: 'secret_text' }),
  });
  console.log(`  ${script}/${name}: set`);
}
// Persist generated app secrets outside the repo so CI reruns keep them stable.
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
const SECRETS_FILE = '/home/z/my-project/snapv2-deploy-secrets.txt';
function genSecret() { return randomBytes(24).toString('base64'); }

let controlSecret = null;
{
  const existing = (await listSecrets('snap-control')).map((s) => s.name);
  if (existing.includes('CONTROL_SECRET')) {
    controlSecret = '(persisted)';
    console.log('  snap-control/CONTROL_SECRET: already set');
  } else {
    controlSecret = randomBytes(32).toString('base64');
    await cf(`/accounts/${AID}/workers/scripts/snap-control/secrets`, {
      method: 'PUT', body: JSON.stringify({ name: 'CONTROL_SECRET', text: controlSecret, type: 'secret_text' }),
    });
    console.log('  snap-control/CONTROL_SECRET: set (new)');
  }
}
await ensureSecret('snap-control', 'CONTROL_PUBLIC_URL', runtimeUrl);
await ensureSecret('snap-chatbot', 'ADMIN_TOKEN', genSecret());
await ensureSecret('snap-chatbot', 'CONTROL_REPORT_URL', controlUrl + '/api/runtime/report');
await ensureSecret('snap-chatbot', 'CONTROL_REPORT_SECRET', genSecret());

if (controlSecret !== '(persisted)' && !existsSync(SECRETS_FILE)) {
  mkdirSync('/home/z/my-project', { recursive: true });
  appendFileSync(SECRETS_FILE,
    `SNAP v2 app secrets (generated ${new Date().toISOString()})\n` +
    `CONTROL_SECRET=${controlSecret}\n` +
    `runtime_url=${runtimeUrl}\ncontrol_url=${controlUrl}\n`);
}

// ---------- deploy runtime ----------

step('deploy runtime (snap-chatbot — same link as v1)');
sh('npx wrangler deploy --config packages/runtime/wrangler.toml --env production', {
  CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: AID,
});

step('health checks');
async function check(url) {
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) return await r.json().catch(() => ({}));
    } catch { /* propagate delay */ }
    await new Promise((res) => setTimeout(res, 2500));
  }
  return null;
}
const h1 = await check(runtimeUrl + '/api/health');
console.log('  runtime  /api/health:', JSON.stringify(h1));
const h2 = await fetch(controlUrl + '/', { signal: AbortSignal.timeout(10000) }).then((r) => r.status).catch(() => 0);
console.log('  control  / (dashboard):', h2 === 200 ? '200 OK' : 'HTTP ' + h2);
const h3 = await fetch(runtimeUrl + '/dashboard/', { signal: AbortSignal.timeout(10000) }).then((r) => r.status).catch(() => 0);
console.log('  runtime  /dashboard/ proxy:', h3 === 200 ? '200 OK' : 'HTTP ' + h3);

console.log(`\nDONE\n  Bot + widget + chat: ${runtimeUrl}\n  Dashboard:           ${controlUrl}  (also ${runtimeUrl}/dashboard/)\n`);
