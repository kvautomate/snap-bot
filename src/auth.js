// SNAP — admin authentication + secret encryption.
//
// Admin password: PBKDF2-SHA256, 10,000 iterations (kept low to stay inside the
// Workers free-tier 10 ms CPU budget; login attempts are throttled with a
// 15-minute lockout after 5 failures). Stored in D1 settings — the app needs
// NO wrangler secrets to run, which keeps first-time deployment one step.
//
// API keys / WhatsApp tokens: AES-256-GCM encrypted with a per-install random
// 32-byte secret also stored in D1. This protects against casual database
// dumps; it is not a defense against an attacker with full D1 write access —
// documented honestly in SPEC.md §Security.

import { bytesToB64, b64ToBytes, randomBytes, randomToken, nowIso, sha256Hex, HttpError, httpError } from './util.js';
import { getSettings, setSettings } from './db.js';
import { limitRemaining, incrLimit } from './ratelimit.js';

const PBKDF2_ITERATIONS = 10000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// C4: failed sign-ins are keyed per network with a high global ceiling — the
// old single global counter (5 failures, any source) let an attacker lock the
// owner out of their own dashboard.
const LOGIN_MAX_FAILS_IP = 10;
const LOGIN_MAX_FAILS_GLOBAL = 100;

async function pbkdf2(password, saltBytes, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    keyMaterial, 256
  );
  return new Uint8Array(bits);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Reads all settings; creates the per-install encryption secret on first run.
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

export async function isInitialized(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").first();
  return !!row && !!row.value;
}

export async function setupAdmin(env, password, setupToken) {
  if (typeof password !== 'string' || password.length < 8) {
    httpError(400, 'Password must be a string of at least 8 characters.');
  }
  if (await isInitialized(env)) {
    httpError(409, 'This installation already has an admin password. Log in, or use Settings to change it.');
  }
  // Create the per-install encryption secret NOW, not on first login: the setup
  // response already carries a session cookie, so the very first provider /
  // connector / WhatsApp save (before any login) must be able to encrypt.
  await initSettings(env);
  // C5: the first admin password may only be created with a one-time setup
  // token — otherwise whoever discovers a fresh deployment first could claim
  // it. Get the token two ways: (a) it is generated on the first setup attempt
  // and printed to the Worker logs (wrangler dev terminal / `npx wrangler tail`),
  // or (b) set the SETUP_TOKEN environment variable yourself.
  if (env.SETUP_TOKEN) {
    if (!timingSafeEqual(String(setupToken || ''), String(env.SETUP_TOKEN))) {
      httpError(400, 'Invalid setup token — use the value of your SETUP_TOKEN environment variable.');
    }
  } else {
    const s = await getSettings(env);
    if (!s.setup_token_hash) {
      const tok = randomToken(12);
      await setSettings(env, { setup_token_hash: await sha256Hex(tok) });
      console.log('');
      console.log('==============================================');
      console.log('SNAP SETUP TOKEN: ' + tok);
      console.log('One-time token for creating the admin password.');
      console.log('Paste it (with your password) on the setup screen.');
      console.log('Production: read it via `npx wrangler tail`.');
      console.log('==============================================');
      console.log('');
      httpError(400, 'Setup token required (a fresh one was just generated). It is printed in the Worker logs — the wrangler dev terminal locally, `npx wrangler tail` in production — or set a SETUP_TOKEN environment variable.');
    }
    const provided = String(setupToken || '');
    if (!provided || !timingSafeEqual(await sha256Hex(provided), s.setup_token_hash)) {
      httpError(400, 'Invalid or missing setup token — the current one is printed in the Worker logs (`npx wrangler tail` in production).');
    }
  }
  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('admin_salt', ?)").bind(bytesToB64(salt)),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('admin_hash', ?)").bind(bytesToB64(hash)),
  ]);
  // Single-use: consume the token once the admin exists.
  await setSettings(env, { setup_token_hash: '' });
}

export async function changePassword(env, current, next) {
  await verifyAdminPassword(env, current); // throws on mismatch
  if (typeof next !== 'string' || next.length < 8) {
    httpError(400, 'New password must be at least 8 characters.');
  }
  const salt = randomBytes(16);
  const hash = await pbkdf2(next, salt, PBKDF2_ITERATIONS);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('admin_salt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(bytesToB64(salt)),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('admin_hash', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(bytesToB64(hash)),
  ]);
  // Invalidate all existing sessions after a password change.
  await env.DB.prepare('DELETE FROM sessions').run();
}

export async function verifyAdminPassword(env, password) {
  const s = await initSettings(env);
  if (!s.admin_hash || !s.admin_salt) httpError(409, 'Admin password is not set up yet.');
  const attempt = await pbkdf2(String(password ?? ''), b64ToBytes(s.admin_salt), PBKDF2_ITERATIONS);
  if (!timingSafeEqual(bytesToB64(attempt), s.admin_hash)) {
    httpError(401, 'Incorrect password.');
  }
}

export async function login(env, password, ip) {
  await initSettings(env);
  // C4: per-network failure counter (daily) + high global ceiling. Successes
  // never count. The owner can always sign in from their own network even
  // while an attacker's network is locked out.
  const ipKey = 'loginfail:ip:' + (ip || 'local');
  if ((await limitRemaining(env, ipKey, LOGIN_MAX_FAILS_IP)) <= 0) {
    httpError(429, 'Too many failed sign-in attempts from your network today. Try again tomorrow, or sign in from your usual network.');
  }
  if ((await limitRemaining(env, 'loginfail:global', LOGIN_MAX_FAILS_GLOBAL)) <= 0) {
    httpError(429, 'Too many failed sign-in attempts. Try again tomorrow.');
  }
  try {
    await verifyAdminPassword(env, password);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) {
      await incrLimit(env, ipKey);
      await incrLimit(env, 'loginfail:global');
    }
    throw e;
  }
  return createSession(env);
}

// --- sessions ---

export async function createSession(env) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await env.DB.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(token), nowIso(), expires).run();
  return token;
}

export async function validSession(env, token) {
  if (!token) return false;
  const row = await env.DB.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token)).first();
  return !!row && row.expires_at > nowIso();
}

export async function destroySession(env, token) {
  if (!token) return;
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
}

export function sessionCookie(token, secure) {
  return `snap_session=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
}

export function clearedCookie(secure) {
  return `snap_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

// CSRF guard: browsers always send Origin on cross-site POSTs. If an Origin
// header is present it must match this deployment. Absent Origin = non-browser
// client (curl / tests), which cannot carry ambient credentials.
export function originAllowed(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    const o = new URL(origin);
    return o.host === url.host;
  } catch {
    return false;
  }
}

// --- secret encryption (provider API keys, WhatsApp token) ---

// G16: the AES key is per-install and never rotates — cache the imported key
// per isolate for 60s so decryptSecret stops issuing a D1 read on every call
// (the health check decrypts every connector config, WhatsApp decrypts 2-3).
let _aesCache = { key: null, at: 0 };
async function aesKey(env) {
  if (_aesCache.key && Date.now() - _aesCache.at < 60000) return _aesCache.key;
  let row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'app_secret'").first();
  if (!row) {
    // Self-heal instead of a hard 500: install a fresh secret. Values encrypted
    // with an older (lost) secret were undecryptable anyway.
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

// Masks a key for dashboard display: shows provider prefix + last 4 chars only.
export function maskKey(k) {
  if (!k) return '';
  const clean = String(k);
  if (clean.length <= 8) return clean.slice(0, 2) + '…';
  return clean.slice(0, 6) + '…' + clean.slice(-4);
}
