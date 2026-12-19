#!/usr/bin/env node
// SNAP v2 — one-shot provisioning for a fresh Cloudflare account.
//
//   CLOUDFLARE_API_TOKEN=… npm run provision
//
// Creates: control D1 + runtime D1, runtime R2 bucket; writes the database
// ids into both wrangler.toml files; generates a CONTROL_SECRET; prints the
// remaining wrangler secret commands and deploy order.
import { readFile, writeFile } from 'node:fs/promises';

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('Set CLOUDFLARE_API_TOKEN (Account: Read, D1: Edit, Workers R2 Storage: Edit, Workers Scripts: Edit, Workers KV Storage: Edit, Workers AI: Edit, Account Settings: Read).');
  process.exit(1);
}

const CF = 'https://api.cloudflare.com/client/v4';
async function cf(path, opts = {}) {
  const r = await fetch(CF + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const j = await r.json();
  if (!r.ok || j.success === false) {
    throw new Error(`${path}: ${(j.errors && j.errors[0] && j.errors[0].message) || 'HTTP ' + r.status}`);
  }
  return j.result;
}

const accounts = await cf('/accounts?per_page=5');
const account = accounts[0];
if (!account) { console.error('Token cannot see any account.'); process.exit(1); }
console.log('Account:', account.name, account.id);

const suffix = Math.random().toString(36).slice(2, 8);

// 1) control-plane D1
const controlDb = await cf(`/accounts/${account.id}/d1/database`, {
  method: 'POST', body: JSON.stringify({ name: 'snap-control' }),
});
console.log('control D1:', controlDb.uuid);

// 2) runtime D1
const runtimeDb = await cf(`/accounts/${account.id}/d1/database`, {
  method: 'POST', body: JSON.stringify({ name: 'snap-db' }),
});
console.log('runtime D1:', runtimeDb.uuid);

// 3) runtime R2 bucket
await cf(`/accounts/${account.id}/r2/buckets`, {
  method: 'POST', body: JSON.stringify({ name: 'snap-files-' + suffix }),
});
console.log('R2 bucket: snap-files-' + suffix);

// 4) optional Vectorize index (fails on free plan — noted, not fatal)
try {
  const v = await cf(`/accounts/${account.id}/vectorize/v2/indexes`, {
    method: 'POST', body: JSON.stringify({ name: 'snap-index', config: { dimensions: 384, metric: 'cosine' } }),
  });
  console.log('Vectorize index:', v.uuid || 'created');
} catch (e) {
  console.log('Vectorize skipped (free plan?) — D1 retrieval stays active:', e.message.slice(0, 120));
}

// 5) write ids into the wrangler.toml files
async function patchId(path, id) {
  const t = await readFile(path, 'utf8');
  await writeFile(path, t.replaceAll('SETUP_FILLS_THIS', id));
}
await patchId('packages/control/wrangler.toml', controlDb.uuid);
await patchId('packages/runtime/wrangler.toml', runtimeDb.uuid);
// R2 bucket name
const rt = await readFile('packages/runtime/wrangler.toml', 'utf8');
await writeFile('packages/runtime/wrangler.toml',
  rt.replaceAll('bucket_name = "snap-files"', `bucket_name = "snap-files-${suffix}"`));

// 6) CONTROL_SECRET
const { randomBytes } = await import('node:crypto');
const secret = randomBytes(32).toString('base64');

console.log(`
Provisioned. Finish setup:

  1. npx wrangler deploy --config packages/runtime/wrangler.toml        # trial runtime (self-hosted)
  2. cd packages/control && npx wrangler secret put CONTROL_SECRET      # paste:
     ${secret}
  3. npx wrangler secret put CONTROL_PUBLIC_URL                         # e.g. https://snap-control.<you>.workers.dev
  4. npx wrangler deploy --config packages/control/wrangler.toml        # dashboard + deploy service
  5. Open https://snap-control.<you>.workers.dev → sign up → create a bot → Deploy tab.

Trial-run self-hosting instead? Skip 1: the dashboard can deploy the runtime
into your own account with your own scoped token (same flow as clients).
`);
