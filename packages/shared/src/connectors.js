// SNAP v2 — connector kit. Database access for the "Data" nodes and the LLM
// tool-calling loop, plus the v1 live-data sources kept for compatibility.
//
// Two access modes (plan §4.6):
//   - named queries: SQL/endpoint written by the bot builder, parameterized,
//     exposed to the model under a friendly name (safe default);
//   - guarded NL→SQL: model generates a SELECT, validated by sqlguard.js
//     (allow-listed tables, read-only, LIMIT enforced) before execution.
//
// Every adapter implements:
//   testConnection(type, cfg)  -> { ok, latencyMs, detail }
//   runSql(type, cfg, sql, params)     -> { ok, rows, columns?, error? }
//   lookup(type, cfg, terms, kv)       -> { ok, rows:[{key,value,url?}], error? }
//
// TCP drivers (postgres, mysql) are loaded with dynamic import so the bundle
// only pays for them when actually used, and unit tests need no socket.

import { fetchWithTimeout, nowIso, parseJson, contentTokens } from './util.js';
import { guardSql } from './sqlguard.js';

export const CONNECTION_TYPES = {
  postgres: {
    label: 'PostgreSQL', fields: [
      ['url', 'Connection URL (postgres://user:pass@host:5432/db)', 'text', true],
      ['schema', 'Allow-listed tables JSON, e.g. [{"table":"products","columns":["name","price"]}]', 'text', false],
    ],
    help: 'Runs guarded SELECTs over TCP (nodejs_compat). Use a read-only role.',
  },
  mysql: {
    label: 'MySQL', fields: [
      ['url', 'Connection URL (mysql://user:pass@host:3306/db)', 'text', true],
      ['schema', 'Allow-listed tables JSON', 'text', false],
    ],
    help: 'Runs guarded SELECTs over TCP (nodejs_compat). Use a read-only role.',
  },
  mongo: {
    label: 'MongoDB (Atlas Data API)', fields: [
      ['appId', 'Atlas App ID', 'text', true],
      ['apiKey', 'Data API key', 'password', true],
      ['cluster', 'Cluster / data source name (default Cluster0)', 'text', false],
      ['database', 'Database name', 'text', true],
      ['collection', 'Collection', 'text', true],
      ['filterJson', 'Default EJSON filter template, {q} = search text', 'text', false],
    ],
    help: 'Queries via the Atlas Data API over HTTPS — works everywhere, no TCP.',
  },
  d1: {
    label: 'Cloudflare D1 (external account)', fields: [
      ['accountId', 'Account ID', 'text', true],
      ['databaseId', 'Database ID', 'text', true],
      ['apiToken', 'API token (D1:Edit)', 'password', true],
      ['schema', 'Allow-listed tables JSON (empty = single-table lookup mode)', 'text', false],
    ],
    help: 'Runs guarded SQL against a D1 database in any Cloudflare account.',
  },
  supabase: {
    label: 'Supabase', fields: [
      ['url', 'Project URL (https://xyz.supabase.co)', 'text', true],
      ['serviceKey', 'Service-role key', 'password', true],
      ['table', 'Table name', 'text', true],
      ['keyColumn', 'Key column', 'text', true],
      ['valueColumn', 'Value column', 'text', true],
    ],
    help: 'Reads rows via the Supabase REST API (PostgREST).',
  },
  gsheet: {
    label: 'Google Sheet (published CSV)', fields: [
      ['csvUrl', 'Published-to-web CSV URL', 'text', true],
      ['headerRow', 'Skip first row as header (yes/no)', 'text', false],
    ],
    help: 'File → Share → Publish to web → CSV. The client edits the sheet; the bot reads the latest values.',
  },
  rest: {
    label: 'REST / JSON API', fields: [
      ['url', 'Endpoint URL (use {q} where the search term goes)', 'text', true],
      ['method', 'HTTP method (GET/POST)', 'text', false],
      ['headersJson', 'Headers JSON', 'text', false],
      ['bodyJson', 'POST body JSON template, {"query":"{q}"}', 'text', false],
      ['keyPath', 'Dot path to the item name (e.g. items.0.name)', 'text', false],
      ['valuePath', 'Dot path to the value', 'text', false],
      ['rowsPath', 'Dot path to the rows array (generic mode)', 'text', false],
    ],
    help: 'Any JSON API. Array responses are mapped item-by-item.',
  },
  shopify: {
    label: 'Shopify store (public)', fields: [['shopDomain', 'Store domain (myshop.myshopify.com)', 'text', true]],
    help: 'Reads the public /products.json — live prices and stock, zero setup.',
  },
  woocommerce: {
    label: 'WooCommerce store (public)', fields: [['siteUrl', 'Site URL (https://store.example.com)', 'text', true]],
    help: 'Reads the public WooCommerce Store API — live prices and stock, zero setup.',
  },
};

function getPath(obj, path) {
  let cur = obj;
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function parseSchema(raw) {
  const arr = parseJson(raw, []);
  return Array.isArray(arr) ? arr : [];
}

// --- TCP adapters (dynamic import; injectable driver for tests) ---

async function pgDriver() { return import('postgres'); }
async function myDriver() { return import('mysql2/promise'); }

export async function runPostgres(cfg, sqlText, params) {
  const mod = await pgDriver();
  const sql = mod.default(String(cfg.url), { max: 1, prepare: false, connect_timeout: 10 });
  try {
    const rows = await sql.unsafe(sqlText, params || []);
    const columns = rows.length ? Object.keys(rows[0]) : [];
    return { ok: true, rows: rows.map((r) => toPlain(r)), columns };
  } finally {
    try { await sql.end({ timeout: 1 }); } catch { /* ignore */ }
  }
}

export async function runMysql(cfg, sqlText, params) {
  const mod = await myDriver();
  const conn = await mod.default.createConnection({ uri: String(cfg.url), connectTimeout: 10000 });
  try {
    const [rows] = await conn.query({ sql: sqlText, values: params || [] });
    const list = Array.isArray(rows) ? rows : [rows];
    const columns = list.length ? Object.keys(list[0]) : [];
    return { ok: true, rows: list.map((r) => toPlain(r)), columns };
  } finally {
    try { await conn.end(); } catch { /* ignore */ }
  }
}

// Wrap Buffer/BigInt/etc so JSON serialization cannot throw.
function toPlain(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (v === null || v === undefined) out[k] = null;
    else if (typeof v === 'bigint') out[k] = String(v);
    else if (typeof v === 'object' && typeof v.toString === 'function' && !(Array.isArray(v))) out[k] = v instanceof Date ? v.toISOString() : String(v);
    else out[k] = v;
  }
  return out;
}

// --- HTTP SQL adapters ---

export async function runD1Http(cfg, sqlText, params) {
  const r = await fetchWithTimeout(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.apiToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: sqlText, params: params || [] }),
    }, 20000);
  const j = await r.json();
  if (!j.success) return { ok: false, rows: [], error: (j.errors && j.errors[0] && j.errors[0].message) || 'D1 query failed' };
  const res0 = (j.result && j.result[0]) || { results: [] };
  const results = res0.results || [];
  return { ok: true, rows: results.map(toPlain), columns: results.length ? Object.keys(results[0]) : [] };
}

export async function runMongo(cfg, filter, { limit = 20 } = {}) {
  const cluster = String(cfg.cluster || 'Cluster0');
  const url = `https://data.mongodb-api.com/app/${encodeURIComponent(cfg.appId)}/endpoint/data/v1/action/find`;
  const body = {
    dataSource: cluster,
    database: cfg.database,
    collection: cfg.collection,
    filter: filter || {},
    limit,
  };
  const r = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', apikey: cfg.apiKey },
    body: JSON.stringify(body),
  }, 20000);
  const j = await r.json();
  if (j.error) return { ok: false, rows: [], error: String(j.error).slice(0, 200) };
  const docs = (j.documents || []).map((d) => { const { _id, ...rest } = d; return toPlain(rest); });
  return { ok: true, rows: docs, columns: docs.length ? Object.keys(docs[0]) : [] };
}

// --- generic guarded SQL entry (postgres/mysql/d1) ---

export async function guardedSql(type, cfg, sqlText, params = []) {
  const schema = parseSchema(cfg.schema);
  const g = guardSql(sqlText, schema);
  if (!g.ok) return { ok: false, rows: [], error: g.error };
  if (type === 'postgres') return runPostgres(cfg, g.sql, params);
  if (type === 'mysql') return runMysql(cfg, g.sql, params);
  if (type === 'd1') return runD1Http(cfg, g.sql, params);
  return { ok: false, rows: [], error: 'SQL is not supported for connection type: ' + type };
}

// --- key-value lookup (v1 live-intents compatibility) ---

function filterRowsByTerms(rows, terms) {
  if (!terms || !terms.length) return rows;
  return rows.filter((r) => {
    const s = JSON.stringify(r).toLowerCase();
    return terms.some((t) => s.includes(t));
  });
}

function parseCsv(text) {
  const rows = [];
  let cur = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { cur.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      cur.push(field); field = '';
      if (cur.length > 1 || cur[0] !== '') rows.push(cur);
      cur = [];
    } else field += c;
  }
  if (field !== '' || cur.length) { cur.push(field); if (cur.length > 1 || cur[0] !== '') rows.push(cur); }
  return rows;
}

export async function lookup(type, cfg, terms, kv = {}) {
  if (type === 'shopify') {
    const domain = String(cfg.shopDomain || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const r = await fetchWithTimeout(`https://${domain}/products.json?limit=25`, {}, 15000);
    const j = await r.json();
    const rows = (j.products || []).map((p) => ({
      key: p.title,
      value: (p.variants || []).map((v) => `${v.title || 'default'}: ${v.available ? 'in stock' : 'out of stock'} — ${v.price}`).join(' | '),
      url: `https://${domain}/products/${p.handle}`,
    }));
    return { ok: true, rows: filterRowsByTerms(rows, terms).slice(0, 5) };
  }
  if (type === 'woocommerce') {
    const site = String(cfg.siteUrl || '').replace(/\/+$/, '');
    const r = await fetchWithTimeout(`${site}/wp-json/wc/store/v1/products?per_page=25`, {}, 15000);
    const j = await r.json();
    const rows = (j || []).map((p) => ({
      key: p.name,
      value: `${p.prices && p.prices.price ? p.prices.price / 100 : ''} ${p.prices && p.prices.currency_code || ''} — ${p.is_in_stock ? 'in stock' : 'out of stock'}`.trim(),
      url: p.permalink || null,
    }));
    return { ok: true, rows: filterRowsByTerms(rows, terms).slice(0, 5) };
  }
  if (type === 'gsheet') {
    const r = await fetchWithTimeout(String(cfg.csvUrl), {}, 15000);
    const text = await r.text();
    const table = parseCsv(text);
    const skip = String(cfg.headerRow || 'no').toLowerCase() === 'yes';
    const body = skip ? table.slice(1) : table;
    const rows = body.filter((cols) => cols.length >= 2).map((cols) => ({ key: cols[0], value: cols.slice(1).join(' — ') }));
    return { ok: true, rows: filterRowsByTerms(rows, terms).slice(0, 5) };
  }
  if (type === 'supabase') {
    const base = String(cfg.url).replace(/\/+$/, '');
    const params = new URLSearchParams({ select: `${cfg.keyColumn},${cfg.valueColumn}`, limit: '100' });
    if (terms && terms.length) params.set('or', `(${terms.map((t) => `${cfg.keyColumn}.ilike.*${t}*`).join(',')})`);
    const r = await fetchWithTimeout(`${base}/rest/v1/${encodeURIComponent(cfg.table)}?${params}`, {
      headers: { apikey: cfg.serviceKey, Authorization: 'Bearer ' + cfg.serviceKey },
    }, 15000);
    const j = await r.json();
    if (!Array.isArray(j)) return { ok: false, rows: [], error: 'Unexpected Supabase response' };
    return { ok: true, rows: j.map((row) => ({ key: row[cfg.keyColumn], value: row[cfg.valueColumn] })).slice(0, 5) };
  }
  if (type === 'rest') {
    const termsStr = (terms || []).join(' ');
    const url = String(cfg.url).replace(/\{q\}/g, encodeURIComponent(termsStr));
    const headers = parseJson(cfg.headersJson, {});
    const method = String(cfg.method || 'GET').toUpperCase();
    const body = method === 'POST' ? String(cfg.bodyJson || '').replace(/\{q\}/g, termsStr) : undefined;
    const r = await fetchWithTimeout(url, { method, headers, body }, 15000);
    const j = await r.json();
    const rows = (getPath(j, cfg.rowsPath || '') ?? j);
    const list = Array.isArray(rows) ? rows : [rows];
    const mapped = list.map((item) => ({
      key: String(getPath(item, cfg.keyPath || 'name') ?? ''),
      value: String(getPath(item, cfg.valuePath || 'value') ?? ''),
      url: (item && item.url) || null,
    }));
    return { ok: true, rows: filterRowsByTerms(mapped, terms).slice(0, 5) };
  }
  if (type === 'mongo') {
    const termsStr = (terms || []).join(' ');
    const filter = parseJson(String(cfg.filterJson || '').replace(/\{q\}/g, termsStr), {});
    const res = await runMongo(cfg, filter, { limit: 5 });
    if (!res.ok) return res;
    const kc = kv.keyColumn || Object.keys(res.rows[0] || { name: 1 })[0];
    const vc = kv.valueColumn || Object.keys(res.rows[0] || { name: 1, value: 1 })[1] || kc;
    return { ok: true, rows: res.rows.map((d) => ({ key: String(d[kc] ?? ''), value: String(d[vc] ?? '') })).slice(0, 5) };
  }
  if (type === 'd1' || type === 'postgres' || type === 'mysql') {
    // single-table lookup mode when no allow-list schema is configured
    const schema = parseSchema(cfg.schema);
    if (schema.length) return { ok: false, rows: [], error: 'This connection uses guarded SQL mode — configure a named query instead.' };
    const table = cfg.table; if (!table) return { ok: false, rows: [], error: 'Missing table in connection config.' };
    const where = (terms || []).map(() => `${String(cfg.keyColumn)} LIKE ?`).join(' OR ') || '1=1';
    const params = (terms || []).map((t) => '%' + t + '%');
    const sqlText = `SELECT ${String(cfg.keyColumn)} AS k, ${String(cfg.valueColumn)} AS v FROM ${table} WHERE ${where} LIMIT 5`;
    const res = type === 'd1' ? await runD1Http(cfg, sqlText, params)
      : type === 'postgres' ? await runPostgres(cfg, sqlText, params)
      : await runMysql(cfg, sqlText, params);
    if (!res.ok) return res;
    return { ok: true, rows: res.rows.map((r) => ({ key: String(r.k ?? ''), value: String(r.v ?? '') })) };
  }
  return { ok: false, rows: [], error: 'Unknown connection type: ' + type };
}

// Connection health test from the dashboard.
export async function testConnection(type, cfg) {
  const started = Date.now();
  try {
    if (type === 'postgres') {
      const res = await runPostgres(cfg, 'SELECT 1 AS ok', []);
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'SELECT 1 succeeded' : res.error };
    }
    if (type === 'mysql') {
      const res = await runMysql(cfg, 'SELECT 1 AS ok', []);
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'SELECT 1 succeeded' : res.error };
    }
    if (type === 'd1') {
      const res = await runD1Http(cfg, 'SELECT 1 AS ok', []);
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'SELECT 1 succeeded' : res.error };
    }
    if (type === 'mongo') {
      const res = await runMongo(cfg, {}, { limit: 1 });
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'find({}) succeeded' : res.error };
    }
    if (type === 'supabase') {
      const res = await lookup('supabase', cfg, [], { keyColumn: cfg.keyColumn, valueColumn: cfg.valueColumn });
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'REST query succeeded' : res.error };
    }
    if (type === 'rest') {
      const res = await lookup('rest', { ...cfg, url: String(cfg.url).replace(/\{q\}/g, 'test') }, []);
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? 'endpoint reachable' : res.error };
    }
    if (type === 'shopify' || type === 'woocommerce' || type === 'gsheet') {
      const res = await lookup(type, cfg, []);
      return { ok: res.ok, latencyMs: Date.now() - started, detail: res.ok ? `reachable (${res.rows.length} rows)` : res.error };
    }
    return { ok: false, latencyMs: Date.now() - started, detail: 'Unknown connection type' };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, detail: String((e && e.message) || e).slice(0, 200) };
  }
}
