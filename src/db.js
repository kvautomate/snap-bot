// SNAP — D1 helpers and automatic schema migration.
// The schema lives in schema.sql (single source of truth) and is imported as
// text via the wrangler [[rules]] Text declaration in wrangler.toml, so the
// first request on a fresh database automatically creates every table.

import SCHEMA_SQL from '../schema.sql';
import { nowIso } from './util.js';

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

// Usage counters (free-tier headroom dashboard). Whitelisted columns only.
const USAGE_COLS = new Set(['chats', 'llm_calls', 'embed_calls', 'leads']);

export async function bumpUsage(env, fields) {
  const cols = Object.keys(fields).filter((c) => USAGE_COLS.has(c) && fields[c]);
  if (!cols.length) return;
  const day = nowIso().slice(0, 10);
  const placeholders = ['?', ...cols.map(() => '?')].join(', ');
  const sql = `INSERT INTO usage (day, ${cols.join(', ')}) VALUES (${placeholders}) `
    + `ON CONFLICT(day) DO UPDATE SET ${cols.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}`;
  await env.DB.prepare(sql).bind(day, ...cols.map((c) => fields[c])).run();
}

export async function getUsage(env, days = 7) {
  const today = nowIso().slice(0, 10);
  const rows = await env.DB.prepare('SELECT * FROM usage ORDER BY day DESC LIMIT ?').bind(days).all();
  return { today: today, rows: rows.results };
}
