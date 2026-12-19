// SNAP v2 runtime — admin authentication + secret encryption.
//
// v2 auth model: the dashboard (control plane) holds this deployment's
// ADMIN_TOKEN and calls the admin API with `Authorization: Bearer <token>`.
// Manual (self-hosted) deployments set the same secret via `wrangler secret
// put ADMIN_TOKEN`. There is no password/session flow on the runtime — the
// control plane owns accounts and sessions.
//
// Secrets (provider keys, channel tokens, connection configs): AES-256-GCM
// with a per-install 32-byte secret stored in D1 (same primitive as v1).

import { bytesToB64, b64ToBytes, randomBytes, randomToken, sha256Hex, timingSafeEqual } from '../../shared/src/util.js';

export async function initSettings(env) {
  const rows = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  if (!map.app_secret) {
    const secret = bytesToB64(randomBytes(32));
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('app_secret', ?)").bind(secret).run();
    map.app_secret = secret;
  }
  return map;
}

// Resolve the admin token: explicit secret first, else a stable per-install
// token stored in settings (printed once to the logs when generated, so a
// manual deploy without ADMIN_TOKEN still works).
export async function getAdminToken(env) {
  if (env.ADMIN_TOKEN) return String(env.ADMIN_TOKEN);
  const s = await initSettings(env);
  if (!s.admin_token) {
    const tok = randomToken(24);
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('admin_token', ?)").bind(tok).run();
    s.admin_token = tok;
    console.log('');
    console.log('SNAP runtime admin token (no ADMIN_TOKEN secret set): ' + tok);
    console.log('Set `wrangler secret put ADMIN_TOKEN` for production use.');
    console.log('');
  }
  return s.admin_token;
}

export async function requireAdmin(request, env) {
  const header = request.headers.get('Authorization') || '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const expected = await getAdminToken(env);
  return timingSafeEqual(m[1].trim(), expected);
}

export async function verifyAdminToken(token, env) {
  const expected = await getAdminToken(env);
  return timingSafeEqual(String(token || '').trim(), expected);
}

export async function createAdminToken(env) {
  const tok = randomToken(24);
  await setSettingsKV(env, 'admin_token', tok);
  return tok;
}

async function setSettingsKV(env, key, value) {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}

// --- secret encryption (per-install AES-256-GCM) ---

let _aesCache = { key: null, at: 0 };
async function aesKey(env) {
  if (_aesCache.key && Date.now() - _aesCache.at < 60000) return _aesCache.key;
  let row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'app_secret'").first();
  if (!row) {
    const secret = bytesToB64(randomBytes(32));
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('app_secret', ?)").bind(secret).run();
    row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'app_secret'").first();
  }
  const key = await crypto.subtle.importKey('raw', b64ToBytes(row.value), 'AES-GCM', false, ['encrypt', 'decrypt']);
  _aesCache = { key, at: Date.now() };
  return key;
}

export async function encryptSecret(env, plaintext) {
  const key = await aesKey(env);
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(String(plaintext))));
  return `${bytesToB64(iv)}:${bytesToB64(ct)}`;
}

export async function decryptSecret(env, enc) {
  if (!enc) return null;
  const idx = enc.indexOf(':');
  if (idx < 0) return null;
  const key = await aesKey(env);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(enc.slice(0, idx)) },
    key,
    b64ToBytes(enc.slice(idx + 1))
  );
  return new TextDecoder().decode(pt);
}

export { sha256Hex };
