// SNAP — admin API. Every route here (except state/setup/login) requires a
// valid admin session cookie (enforced by the router in index.js).

import {
  json, nowIso, newId, parseJson, csvBody, VERSION, parseCookies, HttpError, httpError, getClientIp,
} from '../util.js';
import {
  validSession, createSession, sessionCookie, clearedCookie,
  setupAdmin, login as adminLogin, changePassword, destroySession,
  encryptSecret, decryptSecret, maskKey, isInitialized,
} from '../auth.js';
import { parseBot, answerOnce, listProviders, resolveEmbeddingProvider } from '../cascade.js';
import { bumpUsage, getUsage, getSettings, setSettings } from '../db.js';
import { embedTexts, embedOne } from '../embeddings.js';
import { resolveProvider, chatOnce, testProvider, testWorkersAI } from '../llm.js';
import { CONNECTOR_TYPES, connectorTest, validateConnectorConfig } from '../connectors.js';
import { ingestDocument, reindexStep, generateStorm, addStormEntry, promoteUnknown } from '../ingest.js';
import { invalidateCache, loadVectors, topK } from '../retrieval.js';

async function body(request) {
  try { return await request.json(); } catch { return {}; }
}

function ok(data = {}) {
  return json({ ok: true, ...data });
}

function secure(url) {
  return url.protocol === 'https:';
}

async function getBotRow(env, id) {
  const row = await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(id).first();
  if (!row) httpError(404, 'Bot not found.');
  return parseBot(row);
}

const num = (v, dflt) => (Number.isFinite(Number(v)) ? Number(v) : dflt);

function sanitizeIntents(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({
      keywords: Array.isArray(x.keywords) ? x.keywords.map((k) => String(k).slice(0, 60)).filter(Boolean).slice(0, 20) : [],
      connector_id: String(x.connector_id || '').slice(0, 80),
      template: String(x.template || '').slice(0, 600),
    }))
    .filter((x) => x.keywords.length && x.connector_id);
}

// --- auth ---

export async function state(request, env, ctx, params, url) {
  const cookies = parseCookies(request);
  return ok({
    initialized: await isInitialized(env),
    authenticated: await validSession(env, cookies.snap_session),
    version: VERSION,
  });
}

export async function setup(request, env, ctx, params, url) {
  const b = await body(request);
  // C5: the first password needs the one-time setup token (Worker logs or
  // SETUP_TOKEN env var) — see auth.setupAdmin.
  await setupAdmin(env, b.password, b.setupToken);
  const token = await createSession(env);
  return json({ ok: true }, { headers: { 'Set-Cookie': sessionCookie(token, secure(url)) } });
}

export async function login(request, env, ctx, params, url) {
  const b = await body(request);
  // C4: lockout is keyed per client IP inside auth.login.
  const token = await adminLogin(env, b.password, getClientIp(request));
  return json({ ok: true }, { headers: { 'Set-Cookie': sessionCookie(token, secure(url)) } });
}

export async function logout(request, env, ctx, params, url) {
  const cookies = parseCookies(request);
  await destroySession(env, cookies.snap_session);
  return json({ ok: true }, { headers: { 'Set-Cookie': clearedCookie(secure(url)) } });
}

export async function password(request, env, ctx, params, url) {
  const b = await body(request);
  await changePassword(env, b.current, b.next);
  return json({ ok: true }, { headers: { 'Set-Cookie': clearedCookie(secure(url)) } });
}

// --- bots ---

// E8: the four COUNT(*) subqueries scan per-bot rows on every dashboard load —
// cache for 60s. Handlers that change the counts call invalidateBotsList().
let botsCache = { at: 0, bots: null };
function invalidateBotsList() { botsCache = { at: 0, bots: null }; }

export async function botsList(request, env) {
  if (botsCache.bots && Date.now() - botsCache.at < 60000) return ok({ bots: botsCache.bots });
  const res = await env.DB.prepare(
    `SELECT b.*,
       (SELECT COUNT(*) FROM docs d WHERE d.bot_id = b.id) AS doc_count,
       (SELECT COUNT(*) FROM chunks c WHERE c.bot_id = b.id) AS chunk_count,
       (SELECT COUNT(*) FROM storm s WHERE s.bot_id = b.id AND s.active = 1) AS faq_count,
       (SELECT COUNT(*) FROM messages m WHERE m.bot_id = b.id AND m.role = 'user') AS question_count
     FROM bots b ORDER BY b.created_at DESC`
  ).all();
  botsCache = { at: Date.now(), bots: res.results };
  return ok({ bots: botsCache.bots });
}

export async function botsCreate(request, env) {
  const b = await body(request);
  const name = String(b.name || '').trim().slice(0, 120);
  if (!name) httpError(400, 'Bot name is required.');
  const id = newId();
  await env.DB.prepare(
    'INSERT INTO bots (id, name, greeting, persona, brand, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(
    id, name,
    "Hi! I'm the assistant for " + name + '. Ask me anything about our products, services or policies.',
    'You are a friendly, concise customer-support assistant for ' + name + '.',
    JSON.stringify({ color: '#4f46e5', position: 'br', title: name, logoUrl: '' }),
    nowIso()
  ).run();
  invalidateBotsList();
  return ok({ bot: parseBot(await env.DB.prepare('SELECT * FROM bots WHERE id = ?').bind(id).first()) });
}

export async function botGet(request, env, ctx, params) {
  return ok({ bot: await getBotRow(env, params.id) });
}

const BOT_FIELDS = {
  name: (v) => String(v).trim().slice(0, 120) || 'Untitled bot',
  greeting: (v) => String(v ?? '').slice(0, 300),
  persona: (v) => String(v ?? '').slice(0, 1000),
  refuse_topics: (v) => JSON.stringify(Array.isArray(v) ? v.map((x) => String(x).slice(0, 100)).filter(Boolean) : []),
  live_intents: (v) => JSON.stringify(sanitizeIntents(v)),
  brand: (v) => JSON.stringify(v && typeof v === 'object' ? v : {}),
  embedding_provider: (v) => String(v || 'auto').slice(0, 80),
  embedding_model: (v) => (v ? String(v).slice(0, 120) : null),
  llm_provider_id: (v) => (v ? String(v).slice(0, 80) : null),
  whatsapp_number_id: (v) => (v ? String(v).trim().slice(0, 80) : null),
  active: (v) => (v ? 1 : 0),
  cascade: (v) => JSON.stringify({
    stormThreshold: Math.min(0.99, Math.max(0.5, num(v && v.stormThreshold, 0.88))),
    retrievalThreshold: Math.min(0.99, Math.max(0.1, num(v && v.retrievalThreshold, 0.75))),
    llmEnabled: !(v && v.llmEnabled === false),
  }),
};

export async function botPatch(request, env, ctx, params) {
  const b = await body(request);
  const sets = [];
  const binds = [];
  for (const [key, transform] of Object.entries(BOT_FIELDS)) {
    if (!(key in b)) continue;
    sets.push(`${key} = ?`);
    binds.push(transform(b[key]));
  }
  if (!sets.length) httpError(400, 'Nothing to update.');
  const needsReindex = 'embedding_provider' in b || 'embedding_model' in b;
  binds.push(params.id);
  await env.DB.prepare(`UPDATE bots SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
  const bot = await getBotRow(env, params.id);
  if (needsReindex) {
    // Both vector stores become stale when the embedding backend changes;
    // reindexStep (F-04 fix) re-embeds chunks AND storm entries.
    invalidateCache(bot.id, 'chunks');
    invalidateCache(bot.id, 'storm');
  }
  invalidateBotsList();
  return ok({ bot, needsReindex });
}

export async function botDelete(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM chunks WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM storm WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM docs WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM connectors WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM messages WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM leads WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM conversations WHERE bot_id = ?').bind(bot.id),
    env.DB.prepare('DELETE FROM bots WHERE id = ?').bind(bot.id),
  ]);
  invalidateCache(bot.id, 'chunks');
  invalidateCache(bot.id, 'storm');
  invalidateBotsList();
  return ok();
}

// Full data export for one bot (connector configs and provider keys are
// excluded on purpose — they are credentials).
export async function botExport(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const [docs, chunks, storm, messages, leads] = await Promise.all([
    env.DB.prepare('SELECT id, name, source_type, source_ref, chunk_count, created_at FROM docs WHERE bot_id = ?').bind(bot.id).all(),
    env.DB.prepare('SELECT id, doc_id, ord, title, url, text FROM chunks WHERE bot_id = ? ORDER BY doc_id, ord').bind(bot.id).all(),
    env.DB.prepare('SELECT question, answer, origin, active, created_at FROM storm WHERE bot_id = ?').bind(bot.id).all(),
    env.DB.prepare('SELECT role, content, layer, created_at FROM messages WHERE bot_id = ? ORDER BY id DESC LIMIT 500').bind(bot.id).all(),
    env.DB.prepare('SELECT name, email, phone, question, created_at FROM leads WHERE bot_id = ? ORDER BY id DESC').bind(bot.id).all(),
  ]);
  return json({
    ok: true,
    exportedAt: nowIso(),
    note: 'Connector configs and provider API keys are excluded for security. Vectors are excluded — this file is a portable archive; re-ingest the documents on a new installation to rebuild the searchable index.',
    bot: { ...bot, id: bot.id },
    docs: docs.results, chunks: chunks.results, storm: storm.results,
    messages: messages.results, leads: leads.results,
  });
}

// --- knowledge ---

export async function docsList(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const res = await env.DB.prepare('SELECT id, name, source_type, source_ref, chunk_count, created_at FROM docs WHERE bot_id = ? ORDER BY created_at DESC').bind(bot.id).all();
  return ok({ docs: res.results });
}

export async function ingest(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const b = await body(request);
  const sourceType = b.sourceType === 'url' ? 'url' : 'text';
  if (sourceType === 'url' && !/^https?:\/\/.+/i.test(String(b.url || ''))) {
    httpError(400, 'A valid http(s) URL is required for URL ingest.');
  }
  const providerRow = await resolveEmbeddingProvider(env, bot);
  const result = await ingestDocument(env, bot, providerRow, {
    name: b.name, sourceType, text: b.text, url: b.url,
  });
  invalidateBotsList();
  return ok({ ...result });
}

export async function reindex(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const b = await body(request);
  const providerRow = await resolveEmbeddingProvider(env, bot);
  const result = await reindexStep(env, bot, providerRow, { limit: Math.min(25, num(b.limit, 25)), after: b.after });
  return ok({ ...result });
}

export async function docDelete(request, env, ctx, params) {
  const doc = await env.DB.prepare('SELECT id, bot_id FROM docs WHERE id = ?').bind(params.id).first();
  if (!doc) httpError(404, 'Document not found.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM chunks WHERE doc_id = ?').bind(doc.id),
    env.DB.prepare('DELETE FROM docs WHERE id = ?').bind(doc.id),
  ]);
  invalidateCache(doc.bot_id, 'chunks');
  invalidateBotsList();
  return ok();
}

// --- storm (precomputed FAQ answers) ---

export async function stormList(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const res = await env.DB.prepare('SELECT id, question, answer, active, origin, created_at FROM storm WHERE bot_id = ? ORDER BY created_at DESC LIMIT 500').bind(bot.id).all();
  return ok({ storm: res.results });
}

export async function stormCreate(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const b = await body(request);
  if (b.generate) {
    const providers = await listProviders(env, true);
    let provider = null;
    if (b.providerId) {
      const row = providers.find((p) => p.id === b.providerId);
      if (!row) httpError(404, 'Selected provider not found.');
      provider = row;
    } else {
      provider = resolveProvider(providers, bot);
    }
    const result = await generateStorm(env, bot, provider, b.count, await resolveEmbeddingProvider(env, bot));
    invalidateBotsList();
    return ok({ ...result });
  }
  const providerRow = await resolveEmbeddingProvider(env, bot);
  const result = await addStormEntry(env, bot, providerRow, { question: b.question, answer: b.answer });
  invalidateBotsList();
  return ok({ ...result });
}

export async function stormPatch(request, env, ctx, params) {
  const b = await body(request);
  const row = await env.DB.prepare('SELECT id, bot_id FROM storm WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Entry not found.');
  await env.DB.prepare('UPDATE storm SET active = ? WHERE id = ?').bind(b.active ? 1 : 0, params.id).run();
  invalidateCache(row.bot_id, 'storm');
  invalidateBotsList();
  return ok();
}

export async function stormDelete(request, env, ctx, params) {
  const row = await env.DB.prepare('SELECT id, bot_id FROM storm WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Entry not found.');
  await env.DB.prepare('DELETE FROM storm WHERE id = ?').bind(params.id).run();
  invalidateCache(row.bot_id, 'storm');
  invalidateBotsList();
  return ok();
}

// --- testing & learning loop ---

export async function tryQuestion(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const b = await body(request);
  const question = String(b.question || '').trim();
  if (!question) httpError(400, 'Type a question to test.');
  const result = await answerOnce(env, bot, question, { sessionId: 'admin-try', log: false });
  return ok({ result });
}

export async function stormDraft(request, env) {
  const b = await body(request);
  const msg = await env.DB.prepare('SELECT id, bot_id, content FROM messages WHERE id = ? AND role = ?').bind(b.messageId, 'user').first();
  if (!msg) httpError(404, 'Question not found.');
  const bot = await getBotRow(env, msg.bot_id);
  // C6: draft with the LLM directly over the bot's top-k chunks. Never run the
  // full Cascade here — an L4 handoff text must never become a "draft".
  const providers = await listProviders(env, true);
  const llm = resolveProvider(providers, bot);
  if (!llm) {
    return ok({
      answer: '', layer: 'draft',
      message: 'No LLM provider configured — add one under LLM Providers (deployed, Workers AI works with no key), or write the answer yourself.',
    });
  }
  let tops = null;
  let mismatch = false;
  try {
    const providerRow = await resolveEmbeddingProvider(env, bot);
    const emb = await embedOne(env, bot, msg.content, providerRow);
    const rows = await loadVectors(env, bot.id, 'chunks');
    if (rows.length && rows[0].dims === emb.dims) tops = topK(emb.vec, emb.norm, rows, 5);
    else if (rows.length) mismatch = true;
  } catch { /* no embeddings available — treated as no context */ }
  if (!tops || !tops.length) {
    return ok({
      answer: '', layer: 'draft',
      message: mismatch
        ? 'The knowledge index needs a reindex before drafting (embedding backend changed) — or write the answer yourself.'
        : 'No confident knowledge found for this question — add documents about it, or write the answer yourself.',
    });
  }
  const ctx = tops.map((t, i) => `[${i + 1}] ${(t.row.text || '').slice(0, 900)}`).join('\n\n');
  const messages = [
    {
      role: 'system',
      content: 'You draft FAQ answers for a customer-support chatbot. Write a short factual answer (1-4 sentences) to the question using ONLY the numbered CONTEXT. If the CONTEXT does not contain the answer, reply with exactly: NEEDS_CONTEXT.',
    },
    { role: 'user', content: `CONTEXT:\n${ctx}\n\nQUESTION: ${String(msg.content).slice(0, 500)}` },
  ];
  let text = '';
  try {
    const out = await chatOnce(env, llm, { messages, maxTokens: 300, temperature: 0.3 });
    text = String(out.text || '').trim();
  } catch (e) {
    return ok({ answer: '', layer: 'draft', message: `LLM call failed (${String(e.message || e).slice(0, 140)}) — write the answer yourself.` });
  }
  if (/NEEDS_CONTEXT/.test(text) || !text) {
    return ok({ answer: '', layer: 'draft', message: 'The knowledge base does not clearly answer this — write the answer yourself.' });
  }
  return ok({ answer: text, layer: 'draft' });
}

export async function stormPromote(request, env) {
  const b = await body(request);
  const msg = await env.DB.prepare('SELECT id, bot_id, content FROM messages WHERE id = ? AND role = ?').bind(b.messageId, 'user').first();
  if (!msg) httpError(404, 'Question not found.');
  const bot = await getBotRow(env, msg.bot_id);
  const providerRow = await resolveEmbeddingProvider(env, bot);
  const result = await promoteUnknown(env, bot, providerRow, msg.id, b.answer);
  invalidateBotsList();
  return ok({ ...result });
}

// --- connectors ---

export async function connectorsList(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const res = await env.DB.prepare(
    'SELECT id, type, label, enabled, last_status, last_checked, last_latency_ms, last_error, created_at FROM connectors WHERE bot_id = ? ORDER BY created_at DESC'
  ).bind(bot.id).all();
  return ok({ connectors: res.results, types: CONNECTOR_TYPES });
}

export async function connectorsCreate(request, env, ctx, params) {
  const bot = await getBotRow(env, params.id);
  const b = await body(request);
  const type = String(b.type || '');
  if (!CONNECTOR_TYPES[type]) httpError(400, `Unknown connector type: ${type}`);
  const cfg = b.config && typeof b.config === 'object' ? b.config : {};
  validateConnectorConfig(type, cfg);
  const id = newId();
  await env.DB.prepare('INSERT INTO connectors (id, bot_id, type, label, config_enc, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
    .bind(id, bot.id, type, String(b.label || CONNECTOR_TYPES[type].label).slice(0, 120), await encryptSecret(env, JSON.stringify(cfg)), nowIso()).run();
  const row = await env.DB.prepare('SELECT id, type, label, enabled, last_status, last_checked, last_latency_ms, last_error, created_at FROM connectors WHERE id = ?').bind(id).first();
  return ok({ connector: row });
}

export async function connectorPatch(request, env, ctx, params) {
  const b = await body(request);
  const row = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Connector not found.');
  const updates = [];
  const binds = [];
  if ('label' in b) { updates.push('label = ?'); binds.push(String(b.label).slice(0, 120)); }
  if ('enabled' in b) { updates.push('enabled = ?'); binds.push(b.enabled ? 1 : 0); }
  if (b.config && typeof b.config === 'object') {
    validateConnectorConfig(row.type, b.config);
    updates.push('config_enc = ?');
    binds.push(await encryptSecret(env, JSON.stringify(b.config)));
    updates.push("last_status = NULL, last_checked = NULL, last_error = NULL");
  }
  if (!updates.length) httpError(400, 'Nothing to update.');
  binds.push(params.id);
  await env.DB.prepare(`UPDATE connectors SET ${updates.join(', ')} WHERE id = ?`).bind(...binds).run();
  return ok();
}

export async function connectorDelete(request, env, ctx, params) {
  await env.DB.prepare('DELETE FROM connectors WHERE id = ?').bind(params.id).run();
  return ok();
}

export async function connectorTestRoute(request, env, ctx, params) {
  const row = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Connector not found.');
  const cfg = parseJson(await decryptSecret(env, row.config_enc), {});
  const result = await connectorTest(env, row.type, cfg);
  await env.DB.prepare('UPDATE connectors SET last_status = ?, last_checked = ?, last_latency_ms = ?, last_error = ? WHERE id = ?')
    .bind(result.ok ? 'ok' : 'fail', nowIso(), result.latencyMs, result.ok ? null : String(result.detail).slice(0, 300), params.id).run();
  return ok({ result });
}

// --- LLM providers ---

export async function providersList(request, env) {
  const res = await env.DB.prepare('SELECT id, kind, label, base_url, model, embedding_model, is_default, enabled, api_key_enc, created_at FROM providers ORDER BY is_default DESC, created_at ASC').all();
  const providers = [];
  for (const row of res.results) {
    const { api_key_enc, ...rest } = row;
    let masked = '';
    if (api_key_enc) {
      try { masked = maskKey(await decryptSecret(env, api_key_enc)); } catch { masked = '(unreadable)'; }
    }
    providers.push({ ...rest, apiKeyMasked: masked });
  }
  return ok({ providers });
}

export async function providersCreate(request, env) {
  const b = await body(request);
  const kind = b.kind === 'workers-ai' ? 'workers-ai' : 'openai';
  const label = String(b.label || '').trim().slice(0, 80) || (kind === 'workers-ai' ? 'Workers AI' : 'Custom provider');
  const model = String(b.model || '').trim();
  const baseUrl = String(b.base_url || '').trim();
  if (!model) httpError(400, 'Model name is required.');
  if (kind === 'openai' && !/^https?:\/\/.+/i.test(baseUrl)) httpError(400, 'base_url must be a full http(s) URL for OpenAI-compatible providers.');
  if (kind === 'openai' && !b.apiKey) httpError(400, 'API key is required for OpenAI-compatible providers (Workers AI needs none).');
  const id = newId();
  if (b.isDefault) await env.DB.prepare('UPDATE providers SET is_default = 0').run();
  await env.DB.prepare('INSERT INTO providers (id, kind, label, base_url, model, api_key_enc, embedding_model, is_default, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .bind(id, kind, label, kind === 'openai' ? baseUrl.replace(/\/+$/, '') : null, model,
      b.apiKey ? await encryptSecret(env, String(b.apiKey)) : null,
      b.embeddingModel ? String(b.embeddingModel).trim() : null,
      b.isDefault ? 1 : 0, nowIso()).run();
  return ok({ id });
}

export async function providerPatch(request, env, ctx, params) {
  const b = await body(request);
  const row = await env.DB.prepare('SELECT * FROM providers WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Provider not found.');
  const sets = [];
  const binds = [];
  if ('label' in b) { sets.push('label = ?'); binds.push(String(b.label).slice(0, 80)); }
  if ('base_url' in b) { sets.push('base_url = ?'); binds.push(String(b.base_url).trim().replace(/\/+$/, '') || null); }
  if ('model' in b) { sets.push('model = ?'); binds.push(String(b.model).trim()); }
  if ('embedding_model' in b) { sets.push('embedding_model = ?'); binds.push(b.embedding_model ? String(b.embedding_model).trim() : null); }
  if ('enabled' in b) { sets.push('enabled = ?'); binds.push(b.enabled ? 1 : 0); }
  if ('apiKey' in b && b.apiKey) { sets.push('api_key_enc = ?'); binds.push(await encryptSecret(env, String(b.apiKey))); }
  if (b.isDefault) {
    await env.DB.prepare('UPDATE providers SET is_default = 0').run();
    sets.push('is_default = 1');
  }
  if (!sets.length) httpError(400, 'Nothing to update.');
  binds.push(params.id);
  await env.DB.prepare(`UPDATE providers SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
  return ok();
}

export async function providerDelete(request, env, ctx, params) {
  await env.DB.prepare('DELETE FROM providers WHERE id = ?').bind(params.id).run();
  return ok({ note: 'If this was the default provider, pick a new default under LLM Providers.' });
}

export async function providerTest(request, env, ctx, params) {
  const row = await env.DB.prepare('SELECT * FROM providers WHERE id = ?').bind(params.id).first();
  if (!row) httpError(404, 'Provider not found.');
  const result = row.kind === 'workers-ai'
    ? await testWorkersAI(env)
    : await testProvider(env, { ...row, apiKey: row.api_key_enc ? await decryptSecret(env, row.api_key_enc) : null });
  return ok({ result });
}

// --- health ---

export async function health(request, env) {
  const items = [];
  const push = (key, label, okFlag, required, detail, latencyMs, degraded) => items.push({ key, label, ok: okFlag, required, detail: String(detail || '').slice(0, 240), latencyMs: latencyMs ?? null, degraded: !!degraded });

  const t0 = Date.now();
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
    push('d1', 'Database (D1)', true, true, 'Connected', Date.now() - t0);
  } catch (e) {
    push('d1', 'Database (D1)', false, true, e.message || e);
  }

  try {
    const t1 = Date.now();
    const r = await embedTexts(env, { embedding_provider: 'auto', embedding_model: null }, ['health check ping'], null);
    push('embeddings', 'Embeddings', true, true,
      r.backend === 'hash'
        ? 'Offline fallback (hashing) — works everywhere, keyword-level matching. Deploy to Cloudflare (Workers AI) or add an embeddings provider for full semantic search.'
        : 'Backend: ' + r.backend, Date.now() - t1,
      r.backend === 'hash' && !!env.AI); // G16: amber "degraded" when deployed but falling back
  } catch (e) {
    push('embeddings', 'Embeddings', false, true, e.message || e);
  }

  const providers = await listProviders(env, true);
  const def = providers.find((p) => p.is_default && p.enabled);
  if (!def) {
    push('llm', 'LLM provider', false, false, 'No default LLM configured — Cascade layer L3 is disabled. Add one under "LLM Providers" (Workers AI works deployed with no key).');
  } else {
    try {
      const r = def.kind === 'workers-ai' ? await testWorkersAI(env) : await testProvider(env, def);
      push('llm', 'LLM provider (' + def.label + ')', true, false, r.sample || 'OK', r.latencyMs);
    } catch (e) {
      push('llm', 'LLM provider (' + def.label + ')', false, false, e.message || e);
    }
  }

  const s = await getSettings(env);
  // D7: the channel is only "configured" — and only accepts deliveries — once
  // the Meta app secret is saved, because webhook authenticity depends on it.
  const waConfigured = !!(s.wa_token && s.wa_verify_token && s.wa_app_secret_enc);
  push('whatsapp', 'WhatsApp channel', waConfigured, false,
    waConfigured ? 'Configured (deliveries signature-verified)' : 'Not configured (optional — needs token, verify token and app secret)', null);

  const conns = await env.DB.prepare('SELECT * FROM connectors WHERE enabled = 1').all();
  for (const c of conns.results) {
    try {
      const cfg = parseJson(await decryptSecret(env, c.config_enc), {});
      const r = await connectorTest(env, c.type, cfg);
      await env.DB.prepare('UPDATE connectors SET last_status = ?, last_checked = ?, last_latency_ms = ?, last_error = ? WHERE id = ?')
        .bind(r.ok ? 'ok' : 'fail', nowIso(), r.latencyMs, r.ok ? null : String(r.detail).slice(0, 300), c.id).run();
      push('conn:' + c.id, 'Connector: ' + (c.label || c.type), r.ok, false, r.detail, r.latencyMs);
    } catch (e) {
      push('conn:' + c.id, 'Connector: ' + (c.label || c.type), false, false, e.message || e);
    }
  }

  const usage = await getUsage(env, 1);
  return json({
    ok: items.every((i) => !i.required || i.ok),
    items,
    usage: usage.rows[0] || { day: usage.today, chats: 0, llm_calls: 0, embed_calls: 0, leads: 0 },
  });
}

// --- conversations / unknown questions / leads / usage ---

export async function conversations(request, env, ctx, params, url) {
  const botId = url.searchParams.get('botId');
  const layer = url.searchParams.get('layer');
  const q = url.searchParams.get('q');
  const limit = Math.min(200, Number(url.searchParams.get('limit')) || 100);
  let sql = `SELECT m.id, m.bot_id, m.session_id, m.role, m.content, m.layer, m.sources, m.latency_ms, m.promoted, m.created_at, b.name AS bot_name
             FROM messages m JOIN bots b ON b.id = m.bot_id WHERE 1 = 1`;
  const binds = [];
  if (botId) { sql += ' AND m.bot_id = ?'; binds.push(botId); }
  if (layer) { sql += ' AND m.layer = ?'; binds.push(layer); }
  if (q) { sql += ' AND m.content LIKE ?'; binds.push('%' + q + '%'); }
  sql += ' ORDER BY m.id DESC LIMIT ?';
  binds.push(limit);
  const res = await env.DB.prepare(sql).bind(...binds).all();
  return ok({ messages: res.results });
}

export async function unknown(request, env, ctx, params, url) {
  const botId = url.searchParams.get('botId');
  let sql = `SELECT m.content, MAX(m.id) AS last_id, COUNT(*) AS times, MAX(m.created_at) AS last_seen, m.bot_id, b.name AS bot_name
             FROM messages m JOIN bots b ON b.id = m.bot_id
             WHERE m.role = 'user' AND m.layer = 'L4' AND m.promoted = 0`;
  const binds = [];
  if (botId) { sql += ' AND m.bot_id = ?'; binds.push(botId); }
  sql += ' GROUP BY m.bot_id, m.content ORDER BY last_seen DESC LIMIT 100';
  const res = await env.DB.prepare(sql).bind(...binds).all();
  return ok({ unknown: res.results });
}

export async function leads(request, env, ctx, params, url) {
  const botId = url.searchParams.get('botId');
  let sql = 'SELECT l.id, l.bot_id, b.name AS bot_name, l.name, l.email, l.phone, l.question, l.created_at FROM leads l JOIN bots b ON b.id = l.bot_id';
  const binds = [];
  if (botId) { sql += ' WHERE l.bot_id = ?'; binds.push(botId); }
  sql += ' ORDER BY l.id DESC LIMIT 500';
  const res = await env.DB.prepare(sql).bind(...binds).all();
  return ok({ leads: res.results });
}

export async function leadsExport(request, env, ctx, params, url) {
  const botId = url.searchParams.get('botId');
  let sql = 'SELECT l.created_at, b.name AS bot_name, l.name, l.email, l.phone, l.question FROM leads l JOIN bots b ON b.id = l.bot_id';
  const binds = [];
  if (botId) { sql += ' WHERE l.bot_id = ?'; binds.push(botId); }
  sql += ' ORDER BY l.id DESC LIMIT 5000';
  const res = await env.DB.prepare(sql).bind(...binds).all();
  const csv = csvBody(['created_at', 'bot', 'name', 'email', 'phone', 'question'],
    res.results.map((r) => [r.created_at, r.bot_name, r.name, r.email, r.phone, r.question]));
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="snap-leads-${nowIso().slice(0, 10)}.csv"`,
    },
  });
}

export async function usage(request, env) {
  return ok(await getUsage(env, 14));
}

// --- WhatsApp configuration ---

export async function whatsappGet(request, env) {
  const s = await getSettings(env);
  return ok({
    whatsapp: {
      // D7: configured = fully secured (the webhook rejects deliveries without
      // the app secret, so a token without one is not "configured").
      configured: !!(s.wa_token && s.wa_verify_token && s.wa_app_secret_enc),
      numberId: s.wa_number_id || '',
      botId: s.wa_bot_id || '',
      verifyTokenSet: !!s.wa_verify_token,
      appSecretSet: !!s.wa_app_secret_enc,
      callbackUrl: '/api/whatsapp',
    },
  });
}

// Blank secret/token fields mean "keep the saved value" — matching the
// placeholders on the Deploy page. Use DELETE (Clear) to reset everything.
export async function whatsappSet(request, env) {
  const b = await body(request);
  const patch = {};
  if ('numberId' in b && b.numberId) patch.wa_number_id = String(b.numberId).trim().slice(0, 80);
  if ('botId' in b) patch.wa_bot_id = String(b.botId || '').trim().slice(0, 80);
  if ('verifyToken' in b && b.verifyToken) patch.wa_verify_token = String(b.verifyToken).trim().slice(0, 120);
  if ('appSecret' in b && b.appSecret) patch.wa_app_secret_enc = await encryptSecret(env, String(b.appSecret).trim());
  if ('token' in b && b.token) patch.wa_token = await encryptSecret(env, String(b.token));
  await setSettings(env, patch);
  return ok();
}

export async function whatsappClear(request, env) {
  await setSettings(env, { wa_token: '', wa_verify_token: '', wa_number_id: '', wa_bot_id: '', wa_app_secret_enc: '' });
  return ok();
}

// --- settings (E9: message retention) ---

export async function settingsGet(request, env) {
  const s = await getSettings(env);
  return ok({ retention_days: Number(s.retention_days) || 180 });
}

export async function settingsSet(request, env) {
  const b = await body(request);
  const patch = {};
  if ('retention_days' in b) {
    const days = Math.round(Number(b.retention_days));
    if (!Number.isFinite(days) || days < 7 || days > 3650) {
      httpError(400, 'Retention days must be a number between 7 and 3650.');
    }
    patch.retention_days = String(days);
  }
  if (!Object.keys(patch).length) httpError(400, 'Nothing to update.');
  await setSettings(env, patch);
  return ok();
}

// Run the housekeeping purge immediately (the same statements the sampled
// pruneStale pass runs) — useful right after changing the retention setting,
// and deterministic to test.
export async function maintenance(request, env) {
  const s = await getSettings(env);
  const days = Math.max(7, Number(s.retention_days) || 180);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE created_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM conversations WHERE created_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM limits WHERE day < ?').bind(nowIso().slice(0, 10)),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowIso()),
    env.DB.prepare("DELETE FROM usage WHERE day < date('now', '-90 days')"),
  ]);
  return ok({ retentionDays: days, purged: results.map((r) => (r.meta && r.meta.changes) || 0) });
}
