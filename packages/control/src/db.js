// SNAP v2 control plane — D1 helpers + automatic schema migration.

import SCHEMA_SQL from '../schema.sql';
import { nowIso } from '../../shared/src/util.js';

let schemaReady = false;

export async function ensureSchema(env) {
  if (schemaReady) return;
  const cleaned = SCHEMA_SQL.replace(/--[^\n]*/g, '');
  const stmts = cleaned.split(';').map((s) => s.trim()).filter(Boolean);
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

export async function getSettings(env) {
  const rows = await env.DB.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
}

export async function setSettings(env, pairs) {
  const entries = Object.entries(pairs);
  if (!entries.length) return;
  await env.DB.batch(entries.map(([k, v]) =>
    env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v))
  ));
}

export async function audit(env, { workspaceId, userId, action, detail }) {
  await env.DB.prepare('INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(workspaceId || null, userId || null, action, detail ? String(detail).slice(0, 2000) : null, nowIso()).run();
}
