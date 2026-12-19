// SNAP v2 runtime — D1 helpers, automatic schema migration and usage counters.
// The schema lives in schema.sql (single source of truth) and is imported as
// text via the wrangler [[rules]] Text declaration, so the first request on a
// fresh database creates every table (including FTS5 and its triggers). The
// FTS one-time rebuild runs once per database, guarded by a settings flag.

import SCHEMA_SQL from '../schema.sql';
import { nowIso, splitSqlStatements } from '../../shared/src/util.js';

let schemaReady = false;

// Columns added in v2 on top of v1 tables. Applied to stores upgraded from
// SNAP v1 (same database) so no v1 knowledge or history is lost.
const MIGRATION_COLUMNS = [
  ['bots', 'flow_json', 'TEXT'],
  ['bots', 'memory_turns', 'INTEGER NOT NULL DEFAULT 8'],
  ['bots', 'crawl_interval_hours', 'INTEGER NOT NULL DEFAULT 0'],
  ['bots', 'crawl_root', 'TEXT'],
  ['docs', 'status', "TEXT NOT NULL DEFAULT 'ready'"],
  ['docs', 'error', 'TEXT'],
  ['docs', 'bytes', 'INTEGER NOT NULL DEFAULT 0'],
  ['docs', 'r2_key', 'TEXT'],
  ['docs', 'job_id', 'TEXT'],
  ['docs', 'updated_at', 'TEXT'],
  ['chunks', 'vidx', 'INTEGER NOT NULL DEFAULT 1'],
  ['storm', 'vidx', 'INTEGER NOT NULL DEFAULT 1'],
  ['messages', 'channel', "TEXT NOT NULL DEFAULT 'web'"],
  ['messages', 'trace', 'TEXT'],
  ['conversations', 'summary', 'TEXT'],
];

export async function ensureSchema(env) {
  if (schemaReady) return;
  const cleaned = SCHEMA_SQL.replace(/--[^\n]*/g, '');
  const stmts = splitSqlStatements(cleaned);
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s)));
  // Upgrade v1 tables with the v2 columns (idempotent).
  for (const [table, column, decl] of MIGRATION_COLUMNS) {
    try {
      const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
      if ((info.results || []).some((c) => c.name === column)) continue;
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`).run();
    } catch { /* fresh installs already have the right shape */ }
  }
  // One-time FTS rebuild (for stores whose chunks pre-date the triggers).
  const flag = await env.DB.prepare("SELECT value FROM settings WHERE key = 'fts_rebuilt'").first();
  if (!flag || !flag.value) {
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fts_rebuilt', '1')"),
        env.DB.prepare("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild')"),
        env.DB.prepare("INSERT INTO storm_fts(storm_fts) VALUES ('rebuild')"),
      ]);
    } catch { /* non-fatal: keyword search stays optional */ }
  }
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

const USAGE_COLS = new Set(['chats', 'llm_calls', 'embed_calls', 'leads', 'tool_calls', 'files']);

export async function bumpUsage(env, fields) {
  const cols = Object.keys(fields).filter((c) => USAGE_COLS.has(c) && fields[c]);
  if (!cols.length) return;
  const day = nowIso().slice(0, 10);
  const placeholders = ['?', ...cols.map(() => '?')].join(', ');
  const sql = `INSERT INTO usage (day, ${cols.join(', ')}) VALUES (${placeholders}) `
    + `ON CONFLICT(day) DO UPDATE SET ${cols.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}`;
  await env.DB.prepare(sql).bind(day, ...cols.map((c) => fields[c])).run();
}

export async function getUsage(env, days = 14) {
  const today = nowIso().slice(0, 10);
  const rows = await env.DB.prepare('SELECT * FROM usage ORDER BY day DESC LIMIT ?').bind(days).all();
  return { today, rows: rows.results };
}
