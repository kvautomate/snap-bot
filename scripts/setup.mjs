// SNAP — one-time setup for REMOTE deploys (local `npm run dev` needs nothing).
//
// What it does:
//   1. Ensures a D1 database named "snap-db" exists (creates it via the Cloudflare API)
//   2. Patches wrangler.toml with the real database_id (replaces SETUP_FILLS_THIS_AUTOMATICALLY)
//   3. Applies schema.sql to the remote database (idempotent — CREATE IF NOT EXISTS)
//
// Auth: set CLOUDFLARE_API_TOKEN (and optionally CLOUDFLARE_ACCOUNT_ID) — exactly what
// Cloudflare CI (Workers Builds) provides as build environment variables.
// Token permissions: "Edit Cloudflare Workers" template + Account → D1 → Edit.
//
// Idempotent: safe to run on every build; an existing database is reused, never duplicated.

import fs from 'node:fs';

const TOML = 'wrangler.toml';
const DB_NAME = 'snap-db';
const MARKER = 'SETUP_FILLS_THIS_AUTOMATICALLY';
const API = 'https://api.cloudflare.com/client/v4';

async function cf(path, opts, token) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({ success: false, errors: [{ message: 'unparseable response (HTTP ' + r.status + ')' }] }));
  if (!j.success) {
    const msg = (j.errors || []).map((e) => e.message || JSON.stringify(e)).join('; ') || ('HTTP ' + r.status);
    throw new Error('Cloudflare API: ' + msg);
  }
  return j.result;
}

async function resolveAccount(token, explicit) {
  if (explicit) return explicit;
  const accounts = await cf('/accounts?per_page=5', {}, token);
  if (!accounts.length) throw new Error('This token cannot see any Cloudflare account.');
  if (accounts.length > 1) {
    console.error('This token can access multiple accounts. Set CLOUDFLARE_ACCOUNT_ID to one of:');
    for (const a of accounts) console.error('  ' + a.id + '  (' + a.name + ')');
    throw new Error('CLOUDFLARE_ACCOUNT_ID is required for multi-account tokens.');
  }
  return accounts[0].id;
}

function schemaStatements() {
  const sql = fs.readFileSync('schema.sql', 'utf8');
  return sql.replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter(Boolean);
}

async function applySchema(token, accountId, dbId) {
  const stmts = schemaStatements();
  for (const s of stmts) {
    await cf(`/accounts/${accountId}/d1/database/${dbId}/query`, { method: 'POST', body: JSON.stringify({ sql: s }) }, token);
  }
  console.log('  schema applied (' + stmts.length + ' statements)');
}

async function main() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const toml = fs.readFileSync(TOML, 'utf8');
  const needsPatch = toml.includes(MARKER);

  if (!token) {
    if (needsPatch) {
      console.error(`
✖ wrangler.toml still contains "${MARKER}" and CLOUDFLARE_API_TOKEN is not set.

Remote deploy needs a one-time setup. Any ONE of these fixes it:
  1) Deploy with env vars:   CLOUDFLARE_API_TOKEN=xxx npm run deploy
  2) Run setup once locally: CLOUDFLARE_API_TOKEN=xxx npm run setup   (then commit wrangler.toml)
  3) In Cloudflare CI (Workers Builds): add CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
     as build environment variables — the default build command "npm run deploy" handles it.

Token recipe: "Edit Cloudflare Workers" template + Account → D1 → Edit (see DEPLOY.md).`);
      process.exit(1);
    }
    console.log('No CLOUDFLARE_API_TOKEN — local development does not need it. Skipping remote sync.');
    return;
  }

  const accountId = await resolveAccount(token, process.env.CLOUDFLARE_ACCOUNT_ID);

  if (needsPatch) {
    console.log('Looking for D1 database "' + DB_NAME + '"…');
    const dbs = await cf(`/accounts/${accountId}/d1/database?name=${encodeURIComponent(DB_NAME)}`, {}, token);
    let dbId = dbs && dbs.length ? dbs[0].uuid : null;
    if (!dbId) {
      console.log('Creating D1 database "' + DB_NAME + '"…');
      const db = await cf(`/accounts/${accountId}/d1/database`, { method: 'POST', body: JSON.stringify({ name: DB_NAME }) }, token);
      dbId = db.uuid;
    }
    console.log('  database_id: ' + dbId);
    fs.writeFileSync(TOML, toml.replaceAll(MARKER, dbId)); // patch every occurrence (top-level + env.production)
    console.log('  wrangler.toml patched');
    await applySchema(token, accountId, dbId);
  } else {
    console.log('wrangler.toml already configured — syncing schema to remote D1…');
    const m = toml.match(/database_id\s*=\s*"([^"]+)"/);
    if (m) await applySchema(token, accountId, m[1]);
  }

  console.log('\nSetup complete. Next: npx wrangler deploy (npm run deploy does both).');
}

main().catch((e) => {
  console.error('✖ ' + (e && e.message || e));
  process.exit(1);
});
