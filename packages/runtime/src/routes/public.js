// SNAP v2 — public endpoints for the widget and standalone chat page.
// CORS-enabled, rate-limited, flow-driven answers with SSE streaming.

import { corsJson, corsOptions, getClientIp, nowIso } from '../../../shared/src/util.js';
import { getBot } from '../ingest-core.js';
import { parseJson } from '../../../shared/src/util.js';
import { answerOnce, answerStream } from '../answer.js';
import { limitRemaining, incrLimit, LIMITS, pruneStale } from '../ratelimit.js';
import { bumpUsage } from '../db.js';

export function preflight() {
  return corsOptions();
}

export async function publicBot(request, env, ctx, params) {
  const row = await env.DB.prepare('SELECT id, name, greeting, brand, active FROM bots WHERE id = ?').bind(params.id).first();
  if (!row || !row.active) return corsJson({ ok: false, error: 'Bot not found' }, { status: 404 });
  return corsJson({
    ok: true,
    bot: { id: row.id, name: row.name, greeting: row.greeting, brand: parseJson(row.brand, {}) },
  }, { headers: { 'Cache-Control': 'public, max-age=300' } });
}

export async function publicChat(request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body || !body.botId || !body.message) {
    return corsJson({ ok: false, error: 'botId and message are required.' }, { status: 400 });
  }
  const sessionId = String(body.sessionId || '').slice(0, 64) || 'anon';
  const message = String(body.message).slice(0, 2000).trim();
  if (!message) return corsJson({ ok: false, error: 'Empty message.' }, { status: 400 });

  const bot = await getBot(env, String(body.botId));
  if (!bot) return corsJson({ ok: false, error: 'Bot not found or inactive.' }, { status: 404 });

  const ip = getClientIp(request);
  if ((await limitRemaining(env, 'chat:ip:' + ip, LIMITS.chatsPerIp)) <= 0) {
    return corsJson({ ok: false, error: 'Too many messages from this network today. Please try again tomorrow or contact us directly.' }, { status: 429 });
  }
  if ((await limitRemaining(env, 'chat:s:' + sessionId, LIMITS.chatsPerSession)) <= 0) {
    return corsJson({ ok: false, error: 'Daily message limit for this chat reached. Please try again tomorrow or contact us directly.' }, { status: 429 });
  }
  await incrLimit(env, 'chat:ip:' + ip);
  await incrLimit(env, 'chat:s:' + sessionId);
  ctx.waitUntil(pruneStale(env));

  return answerStream(env, ctx, bot, { sessionId, message, channel: 'web' });
}

export async function publicLead(request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body || !body.botId) return corsJson({ ok: false, error: 'botId is required.' }, { status: 400 });
  const bot = await getBot(env, String(body.botId));
  if (!bot) return corsJson({ ok: false, error: 'Bot not found.' }, { status: 404 });

  const sessionId = String(body.sessionId || '').slice(0, 64) || 'anon';
  const name = String(body.name || '').slice(0, 120).trim();
  const email = String(body.email || '').slice(0, 200).trim();
  const phone = String(body.phone || '').slice(0, 60).trim();
  const question = String(body.question || '').slice(0, 2000).trim();
  if (!name && !email && !phone) {
    return corsJson({ ok: false, error: 'Please provide at least one way to contact you.' }, { status: 400 });
  }
  if ((await limitRemaining(env, 'lead:s:' + sessionId, LIMITS.leadsPerSession)) <= 0) {
    return corsJson({ ok: false, error: 'Too many requests.' }, { status: 429 });
  }
  await incrLimit(env, 'lead:s:' + sessionId);
  const leadIp = getClientIp(request);
  if ((await limitRemaining(env, 'lead:ip:' + leadIp, LIMITS.leadsPerIp)) <= 0) {
    return corsJson({ ok: false, error: 'Too many requests from this network today. Please contact us directly instead.' }, { status: 429 });
  }
  await incrLimit(env, 'lead:ip:' + leadIp);

  const { ensureConversation } = await import('../memory.js');
  const conv = await ensureConversation(env, bot.id, sessionId, 'web');
  await env.DB.prepare('INSERT INTO leads (bot_id, conversation_id, session_id, name, email, phone, question, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(bot.id, conv.id, sessionId, name || null, email || null, phone || null, question || null, nowIso()).run();
  await bumpUsage(env, { leads: 1 });
  return corsJson({ ok: true });
}

// Health endpoint used by the deploy service (and monitoring).
export async function health(request, env) {
  let db = 'ok';
  try { await env.DB.prepare('SELECT 1').first(); } catch (e) { db = 'error: ' + String(e.message).slice(0, 100); }
  return corsJson({
    ok: db === 'ok',
    version: 'snap-runtime-2.0.0',
    db,
    vectorize: env.VECTORIZE_INDEX ? 'bound' : 'off',
    workflows: env.INGEST_WORKFLOW ? 'bound' : 'off',
    r2: env.FILES ? 'bound' : 'off',
    ai: env.AI ? 'bound' : 'off',
  });
}
