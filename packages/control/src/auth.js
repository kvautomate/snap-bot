// SNAP v2 control plane — user accounts, sessions and secret encryption.
// PBKDF2-SHA256 (100k iterations — the control plane is not on the 10 ms
// budget critical path; logins are still rate-limited), HTTP-only session
// cookies, AES-256-GCM for client API tokens and runtime admin tokens.

import { bytesToB64, b64ToBytes, randomBytes, randomToken, nowIso, sha256Hex, timingSafeEqual, httpError } from '../../shared/src/util.js';
import { getSettings } from './db.js';

const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function pbkdf2(password, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    keyMaterial, 256
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await pbkdf2(String(password), salt);
  return { salt: bytesToB64(salt), hash: bytesToB64(hash) };
}

export async function verifyPassword(password, saltB64, hashB64) {
  const attempt = await pbkdf2(String(password ?? ''), b64ToBytes(saltB64));
  return timingSafeEqual(bytesToB64(attempt), hashB64);
}

export async function registerUser(env, email, password, name) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) httpError(400, 'A valid email is required.');
  if (typeof password !== 'string' || password.length < 8) httpError(400, 'Password must be at least 8 characters.');
  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(e).first();
  if (existing) httpError(409, 'This email is already registered — sign in instead.');
  const { salt, hash } = await hashPassword(password);
  const id = randomToken(12);
  await env.DB.prepare('INSERT INTO users (id, email, name, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, e, String(name || e.split('@')[0]).slice(0, 80), salt, hash, nowIso()).run();
  // default personal workspace
  await ensureDefaultWorkspace(env, id, e);
  return getUser(env, id);
}

export async function ensureDefaultWorkspace(env, userId, email) {
  const wid = randomToken(10);
  const code = randomToken(6).replace(/[-_]/g, 'x').slice(0, 8).toUpperCase();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO workspaces (id, name, join_code, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(wid, email.split('@')[0] + ' workspace', code, userId, nowIso()),
    env.DB.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
      .bind(wid, userId, nowIso()),
  ]);
  return wid;
}

export async function getUser(env, id) {
  const row = await env.DB.prepare('SELECT id, email, name, created_at FROM users WHERE id = ?').bind(id).first();
  return row || null;
}

export async function loginUser(env, email, password) {
  const e = String(email || '').trim().toLowerCase();
  const row = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(e).first();
  if (!row || !(await verifyPassword(password, row.password_salt, row.password_hash))) {
    httpError(401, 'Incorrect email or password.');
  }
  return getUser(env, row.id);
}

export async function createSession(env, userId) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, nowIso(), expires).run();
  return token;
}

export async function validSession(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token)).first();
  if (!row || row.expires_at <= nowIso()) return null;
  return getUser(env, row.user_id);
}

export async function destroySession(env, token) {
  if (!token) return;
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
}

export function sessionCookie(token) {
  return `snap_ctrl=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; Secure`;
}

export function clearedCookie() {
  return 'snap_ctrl=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0; Secure';
}

export function originAllowed(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try { return new URL(origin).host === url.host; } catch { return false; }
}

// --- workspace access ---

export async function requireMember(env, user, workspaceId) {
  const m = await env.DB.prepare('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?')
    .bind(workspaceId, user.id).first();
  if (!m) httpError(403, 'You are not a member of this workspace.');
  return m.role;
}

export async function listWorkspaces(env, userId) {
  const rows = await env.DB.prepare(
    `SELECT w.id, w.name, w.join_code, w.owner_user_id, m.role FROM workspaces w
     JOIN members m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.created_at`
  ).bind(userId).all();
  return rows.results;
}

// --- secret encryption (per-install AES-256-GCM via CONTROL_SECRET) ---

let _key = null;
let _keyAt = 0;
async function aesKey(env) {
  if (_key && Date.now() - _keyAt < 60000) return _key;
  const secret = env.CONTROL_SECRET;
  if (!secret) httpError(500, 'CONTROL_SECRET is not set — run `wrangler secret put CONTROL_SECRET` (or scripts/provision.mjs).');
  _key = await crypto.subtle.importKey('raw', b64ToBytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  _keyAt = Date.now();
  return _key;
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
    { name: 'AES-GCM', iv: b64ToBytes(enc.slice(0, idx)) }, key, b64ToBytes(enc.slice(idx + 1))
  );
  return new TextDecoder().decode(pt);
}

export { sha256Hex };
