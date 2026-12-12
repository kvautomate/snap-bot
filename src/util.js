// SNAP — shared utilities. Pure JS so it runs in Cloudflare Workers AND Node (unit tests).

export const VERSION = '1.0.0';

export function json(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function corsJson(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  headers.set('Access-Control-Max-Age', '86400');
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function corsOptions() {
  return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  } });
}

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function httpError(status, message, extra = {}) {
  throw new HttpError(status, message, extra);
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function nowIso() {
  return new Date().toISOString();
}

export function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function bytesToHex(b) {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function newId() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return bytesToHex(randomBytes(16));
}

// URL-safe random token (sessions, ids where UUID format is not required).
export function randomToken(n = 32) {
  return b64urlEncode(randomBytes(n));
}

// --- base64 helpers (byte-safe, chunked so large vectors work) ---

export function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function b64urlEncode(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// --- hashing ---

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(d));
}

// FNV-1a 32-bit — deterministic string hash used by the offline embedding fallback.
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// --- fetch / cookies / request helpers ---

export async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export function parseCookies(request) {
  const out = {};
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
      catch { out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
    }
  }
  return out;
}

export function getClientIp(request) {
  return request.headers.get('CF-Connecting-IP')
    || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'local';
}

// --- CSV export helper (with formula-injection guard) ---

export function csvCell(v) {
  let s = v == null ? '' : String(v);
  // Guard spreadsheet formula/DDE injection (=, +, @, tab, CR — and a leading
  // "-", per OWASP, unless the whole cell is a plain negative number, which
  // must stay intact for the leads export).
  if (/^[=+@\t\r]/.test(s) || (/^[-]/.test(s) && !/^[-]?[\d]+([.,][\d]+)?$/.test(s))) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function csvBody(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// --- live-data answer templates: replace {key} placeholders with row values ---

export function fillTemplate(tpl, row) {
  return String(tpl).replace(/\{(\w+)\}/g, (m, k) =>
    row && row[k] !== undefined && row[k] !== null ? String(row[k]) : ''
  );
}

export function parseJson(s, dflt) {
  if (s === null || s === undefined || s === '') return dflt;
  try {
    const v = JSON.parse(s);
    return v === null || v === undefined ? dflt : v;
  } catch {
    return dflt;
  }
}

// --- natural-language search helpers (live-data connectors + keyword fallback) ---

// English question stopwords. Intent keywords ("price", "stock", …) are stripped
// separately by searchTerms(); everything else meaningful becomes a search token.
const STOPWORDS = new Set(('the a an and or but if then else when what which who whom whose where why how ' +
  'is are was were be been being am do does did doing have has had having can could will would shall should ' +
  'may might must of for in on at by to from with about into over under after before between out off up down ' +
  'as it its this that these those there here you your yours we our us they their them he she his her i me my ' +
  'mine please tell say give show want need like get got any some much many very more most also just so than too ' +
  'now today currently available know think see look find s t d ll m re ve ain aren couldn didn doesn ' +
  'hadn hasn haven isn mightn mustn needn shan wasn weren won wouldn').split(' '));

// Lowercase word tokens (letters/numbers, Unicode-aware), stopwords and 1-2 char
// fragments removed. Pure — unit-tested.
export function contentTokens(text) {
  return (String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

// Search terms for live-data connectors: the matched intent keywords are removed
// from the question first, so "how much is the price of sourdough bread" with the
// keyword "price" yields ["sourdough", "bread"] instead of the whole sentence.
// Falls back to the raw token list when stripping leaves nothing.
export function searchTerms(text, keywords = []) {
  let s = String(text || '');
  for (const k of keywords) {
    const kk = String(k || '').trim();
    if (!kk) continue;
    s = s.replace(new RegExp(kk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  }
  const toks = contentTokens(s);
  return toks.length ? toks : contentTokens(text);
}
