// SNAP — live-data connectors. Every connector implements:
//   test(type, cfg)      → { ok, latencyMs, detail }       (dashboard "Test" button)
//   query(type, cfg, q)  → { ok, rows:[{key,value,url?}], sourceUrl?, error? }
//
// Supported: cloudflare-d1 (external account) · supabase · gsheet · rest ·
// shopify · woocommerce. Shopify/WooCommerce read the client's own public
// store endpoints — zero setup, zero cost. All requests are timed out and
// errors are returned as plain human-readable strings.

import { fetchWithTimeout, nowIso, parseJson, contentTokens, searchTerms, HttpError, httpError } from './util.js';

export const CONNECTOR_TYPES = {
  d1: {
    label: 'Cloudflare D1 (external account)',
    fields: [
      ['accountId', 'Account ID', 'text', true],
      ['databaseId', 'Database ID', 'text', true],
      ['apiToken', 'API token (D1:Edit permission)', 'password', true],
      ['table', 'Table name', 'text', true],
      ['keyColumn', 'Key column (e.g. product)', 'text', true],
      ['valueColumn', 'Value column (e.g. price)', 'text', true],
    ],
    help: 'Runs SQL against a D1 database in another Cloudflare account.',
  },
  supabase: {
    label: 'Supabase',
    fields: [
      ['url', 'Project URL (https://xyz.supabase.co)', 'text', true],
      ['serviceKey', 'Service-role key', 'password', true],
      ['table', 'Table name', 'text', true],
      ['keyColumn', 'Key column', 'text', true],
      ['valueColumn', 'Value column', 'text', true],
    ],
    help: 'Reads rows via the Supabase REST API. Free projects pause after ~7 days of inactivity — run the connector Test button (or a live query) manually each week to keep the project awake.',
  },
  gsheet: {
    label: 'Google Sheet (published CSV)',
    fields: [
      ['csvUrl', 'Published-to-web CSV URL', 'text', true],
      ['headerRow', 'Skip first row as header (yes/no)', 'text', false],
    ],
    help: 'File → Share → Publish to web → CSV. The client edits the sheet; the bot reads the latest values.',
  },
  rest: {
    label: 'REST / JSON API',
    fields: [
      ['url', 'Endpoint URL (use {q} where the search term goes)', 'text', true],
      ['method', 'HTTP method (GET/POST)', 'text', false],
      ['headersJson', 'Headers JSON, e.g. {"Authorization":"Bearer x"}', 'text', false],
      ['bodyJson', 'POST body JSON template, e.g. {"query":"{q}"}', 'text', false],
      ['keyPath', 'Dot path to the item name (e.g. items.0.name or name)', 'text', true],
      ['valuePath', 'Dot path to the value (e.g. price)', 'text', true],
    ],
    help: 'Works with any JSON API. Array responses are mapped item-by-item.',
  },
  shopify: {
    label: 'Shopify store (built-in)',
    fields: [['shopDomain', 'Store domain (myshop.myshopify.com)', 'text', true]],
    help: 'Reads the store’s public /products.json — live prices and stock, zero setup.',
  },
  woocommerce: {
    label: 'WooCommerce store (built-in)',
    fields: [['siteUrl', 'Site URL (https://store.example.com)', 'text', true]],
    help: 'Reads the public WooCommerce Store API — live prices and stock, zero setup.',
  },
};

function domainUrl(v) {
  const s = String(v || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return s;
}

function getPath(obj, path) {
  let cur = obj;
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || (row[0] || '').trim() !== '') rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.length > 1 || (row[0] || '').trim() !== '') rows.push(row);
  }
  return rows;
}

async function runTest(fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    return { ok: true, latencyMs: Date.now() - started, detail: detail || 'Connection OK' };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, detail: String(e.message || e) };
  }
}

// --- test() implementations ---

const TESTS = {
  async d1(cfg) {
    const r = await fetchWithTimeout(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`,
      { method: 'POST', headers: { Authorization: `Bearer ${cfg.apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ sql: 'SELECT 1 AS ok' }) }
    );
    const j = await r.json();
    if (!r.ok || !j.success) throw new Error(`D1 query failed (${r.status}): ${JSON.stringify(j.errors || {}).slice(0, 200)}`);
    return 'D1 reachable, query OK';
  },
  async supabase(cfg) {
    const r = await fetchWithTimeout(
      `${String(cfg.url).replace(/\/+$/, '')}/rest/v1/${encodeURIComponent(cfg.table)}?select=*&limit=1`,
      { headers: { apikey: cfg.serviceKey, Authorization: `Bearer ${cfg.serviceKey}` } }
    );
    if (!r.ok) throw new Error(`Supabase returned ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return 'Table reachable';
  },
  async gsheet(cfg) {
    const r = await fetchWithTimeout(cfg.csvUrl);
    if (!r.ok) throw new Error(`Sheet fetch ${r.status} — is it published to the web as CSV?`);
    const rows = parseCsv(await r.text());
    if (!rows.length) throw new Error('Sheet parsed but contained no rows');
    return `Sheet reachable, ${rows.length} rows`;
  },
  async rest(cfg) {
    const r = await fetchWithTimeout(buildRestUrl(cfg, 'test'), restInit(cfg, 'test'));
    if (!r.ok) throw new Error(`Endpoint returned ${r.status}`);
    await r.json();
    return 'Endpoint reachable, JSON OK';
  },
  async shopify(cfg) {
    const host = domainUrl(cfg.shopDomain);
    const r = await fetchWithTimeout(`https://${host}/products.json?limit=5`);
    if (!r.ok) throw new Error(`/products.json returned ${r.status} (may be disabled by the store)`);
    const j = await r.json();
    return `Store reachable, ${(j.products || []).length} products in first page`;
  },
  async woocommerce(cfg) {
    const base = String(cfg.siteUrl || '').replace(/\/+$/, '');
    const r = await fetchWithTimeout(`${base}/wp-json/wc/store/v1/products?per_page=1`);
    if (!r.ok) throw new Error(`Store API returned ${r.status} — is WooCommerce active?`);
    return 'Store API reachable';
  },
};

function buildRestUrl(cfg, q) {
  const url = String(cfg.url || '').trim();
  if (!/\{q\}/.test(url)) {
    if (url.includes('?')) return url + (url.endsWith('&') ? '' : '&') + 'q=' + encodeURIComponent(q);
    return url;
  }
  return url.replace(/\{q\}/g, encodeURIComponent(q));
}

function restHeaders(cfg) {
  const out = { 'Content-Type': 'application/json' };
  const extra = parseJson(cfg.headersJson, null);
  if (extra && typeof extra === 'object') Object.assign(out, extra);
  return out;
}

function restInit(cfg, q) {
  const method = (cfg.method || 'GET').toUpperCase();
  if (method === 'POST') {
    const tpl = cfg.bodyJson || '{"query":"{q}"}';
    // JSON-escape the question so quotes inside it can't break the body (F-10);
    // templates must reference {q} inside a JSON string value.
    const safe = JSON.stringify(String(q)).slice(1, -1);
    return { method, headers: restHeaders(cfg), body: String(tpl).replace(/\{q\}/g, safe) };
  }
  return { method: 'GET', headers: restHeaders(cfg) };
}

// Table/column names are interpolated into SQL identifiers (values are always
// parameterized) — reject anything that could terminate the identifier.
function sqlIdent(v, label) {
  const s = String(v || '').trim();
  if (!s || /[";`\u0000-\u001f]/.test(s)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(s.slice(0, 40))} — use a plain name without quotes or semicolons.`);
  }
  return s;
}

// --- query() implementations: return {key, value, url?} rows ---
// Every connector matches on the QUESTION'S SEARCH TOKENS (B3), not the whole
// sentence: cascade strips the matched intent keyword + stopwords, so "how much
// is the price of sourdough bread" searches for ["sourdough", "bread"].

// SQL LIKE wildcards inside a token must be escaped (values stay parameterized).
function likeSafe(t) {
  return String(t).replace(/[%_\\]/g, '\\$&').slice(0, 60);
}

const QUERIES = {
  async d1(cfg, q, terms) {
    const table = sqlIdent(cfg.table, 'table name');
    const keyCol = sqlIdent(cfg.keyColumn, 'key column');
    const valueCol = sqlIdent(cfg.valueColumn, 'value column');
    const toks = terms.slice(0, 6);
    const where = toks.map(() => `"${keyCol}" LIKE ? ESCAPE '\\'`).join(' OR ');
    const r = await fetchWithTimeout(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`,
      { method: 'POST', headers: { Authorization: `Bearer ${cfg.apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ params: toks.map((t) => `%${likeSafe(t)}%`), sql: `SELECT "${keyCol}" AS key, "${valueCol}" AS value FROM "${table}" WHERE ${where} LIMIT 5` }) }
    );
    const j = await r.json();
    if (!r.ok || !j.success) throw new Error(`D1 query failed (${r.status})`);
    return (j.result && j.result[0] && j.result[0].results || []).map((x) => ({ key: String(x.key ?? ''), value: String(x.value ?? '') }));
  },
  async supabase(cfg, q, terms) {
    const base = String(cfg.url).replace(/\/+$/, '');
    const col = encodeURIComponent(cfg.keyColumn);
    const ors = terms.slice(0, 6).map((t) => `${col}.ilike.*${encodeURIComponent(likeSafe(t))}*`).join(',');
    const qs = `or=(${ors})&select=${col},${encodeURIComponent(cfg.valueColumn)}&limit=5`;
    const r = await fetchWithTimeout(`${base}/rest/v1/${encodeURIComponent(cfg.table)}?${qs}`, { headers: { apikey: cfg.serviceKey, Authorization: `Bearer ${cfg.serviceKey}` } });
    if (!r.ok) throw new Error(`Supabase returned ${r.status}`);
    const j = await r.json();
    return (Array.isArray(j) ? j : []).map((x) => ({ key: String(x[cfg.keyColumn] ?? ''), value: String(x[cfg.valueColumn] ?? '') }));
  },
  async gsheet(cfg, q, terms) {
    const r = await fetchWithTimeout(cfg.csvUrl);
    if (!r.ok) throw new Error(`Sheet fetch ${r.status}`);
    let rows = parseCsv(await r.text());
    if (String(cfg.headerRow || '').toLowerCase().startsWith('y')) rows = rows.slice(1);
    return rows
      .filter((row) => row.some((c) => {
        const cell = (c || '').toLowerCase();
        return terms.some((t) => cell.includes(t));
      }))
      .slice(0, 5)
      .map((row) => ({ key: row[0] || '', value: row[1] || '', url: row[2] || undefined }));
  },
  async rest(cfg, q, terms) {
    // Servers usually search better with the stripped phrase than the raw question.
    const search = terms.join(' ') || q;
    const r = await fetchWithTimeout(buildRestUrl(cfg, search), restInit(cfg, search));
    if (!r.ok) throw new Error(`Endpoint returned ${r.status}`);
    const j = await r.json();
    const items = Array.isArray(j) ? j : [j];
    const rows = items
      .map((item) => ({
        key: String(getPath(item, cfg.keyPath) ?? ''),
        value: String(getPath(item, cfg.valuePath) ?? ''),
        url: cfg.urlPath ? String(getPath(item, cfg.urlPath) ?? '') || undefined : undefined,
      }))
      .filter((x) => x.key);
    const filtered = rows.filter((x) => terms.some((t) => x.key.toLowerCase().includes(t)));
    return (filtered.length ? filtered : rows).slice(0, 5);
  },
  async shopify(cfg, q, terms) {
    // Follow up to 3 pages of /products.json (100 per page) so stores with
    // more than 100 products are still searchable (F-13).
    const host = domainUrl(cfg.shopDomain);
    const rows = [];
    for (let page = 1; page <= 3 && rows.length < 5; page++) {
      const r = await fetchWithTimeout(`https://${host}/products.json?limit=100&page=${page}`);
      if (!r.ok) throw new Error(`/products.json returned ${r.status}`);
      const j = await r.json();
      const products = j.products || [];
      for (const p of products) {
        if (rows.length >= 5) break;
        const title = (p.title || '').toLowerCase();
        const ptype = (p.product_type || '').toLowerCase();
        if (!terms.some((t) => title.includes(t) || ptype.includes(t))) continue;
        const v = (p.variants && p.variants[0]) || {};
        rows.push({
          key: p.title || 'Product',
          value: `Price: ${v.price ?? 'n/a'} — ${v.available === false ? 'Out of stock' : 'In stock'}`,
          url: `https://${host}/products/${p.handle}`,
        });
      }
      if (products.length < 100) break; // last page reached
    }
    return rows;
  },
  async woocommerce(cfg, q, terms) {
    const base = String(cfg.siteUrl || '').replace(/\/+$/, '');
    // WooCommerce ANDs space-separated words — the stripped tokens are exactly
    // what we want ("sourdough bread" instead of "how much is the sourdough bread").
    const search = terms.join(' ') || q;
    const r = await fetchWithTimeout(`${base}/wp-json/wc/store/v1/products?search=${encodeURIComponent(search)}&per_page=5`);
    if (!r.ok) throw new Error(`Store API returned ${r.status}`);
    const j = await r.json();
    return (Array.isArray(j) ? j : []).map((p) => {
      const prices = p.prices || {};
      const minor = Number(prices.price || 0) / 100;
      const cur = prices.currency_code || '';
      const stock = p.stock_status === 'outofstock' ? 'Out of stock' : 'In stock';
      return {
        key: p.name || 'Product',
        value: `Price: ${cur} ${minor.toFixed(2)} — ${stock}`,
        url: p.permalink || undefined,
      };
    });
  },
};

export async function connectorTest(env, type, cfg) {
  const fn = TESTS[type];
  if (!fn) throw new HttpError(400, `Unknown connector type: ${type}`);
  return runTest(() => fn(cfg));
}

export async function connectorQuery(env, type, cfg, question, terms = null) {
  const fn = QUERIES[type];
  if (!fn) return { ok: false, rows: [], error: `Unknown connector type: ${type}` };
  const started = Date.now();
  try {
    // Search tokens: caller-provided (cascade strips intent keywords), else the
    // generic tokenization of the question. Nothing searchable → no rows.
    const toks = (terms && terms.length ? terms : searchTerms(question)).filter(Boolean).slice(0, 6);
    if (!toks.length) return { ok: true, rows: [], latencyMs: Date.now() - started };
    let rows = await fn(cfg, question, toks);
    // Zero rows after keyword-stripping → retry once with the unstripped tokens:
    // a keyword that IS a product name ("croissant") leaves only filler tokens
    // ("stock") after stripping, so the raw question matches better.
    const raw = contentTokens(question).filter(Boolean).slice(0, 6);
    if (!rows.length && raw.length && raw.join(' ') !== toks.join(' ')) {
      try { rows = await fn(cfg, question, raw); } catch { /* keep the empty first result */ }
    }
    return { ok: true, rows, latencyMs: Date.now() - started };
  } catch (e) {
    return { ok: false, rows: [], error: String(e.message || e), latencyMs: Date.now() - started };
  }
}

export function connectorDefaults(type) {
  const t = CONNECTOR_TYPES[type];
  if (!t) return {};
  const out = {};
  for (const [name] of t.fields) out[name] = '';
  return out;
}

export function validateConnectorConfig(type, cfg) {
  const t = CONNECTOR_TYPES[type];
  if (!t) httpError(400, `Unknown connector type: ${type}`);
  for (const [name, , , required] of t.fields) {
    if (required && !(cfg[name] || '').trim()) {
      httpError(400, `Missing required field "${name}" for ${t.label} connector.`);
    }
  }
}
