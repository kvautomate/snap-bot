// SNAP — public endpoints for the embeddable widget and the trial chat page.
// CORS-enabled (widgets live on client websites), rate-limited, and the only
// place visitor questions enter the system.

import { corsJson, corsOptions, nowIso, parseJson, getClientIp, HttpError, httpError } from '../util.js';
import { getBot, planAnswer, resolveEmbeddingProvider, ensureConversation, logMessage } from '../cascade.js';
import { streamTokens } from '../llm.js';
import { bumpUsage } from '../db.js';
import { limitRemaining, incrLimit, LIMITS, pruneStale } from '../ratelimit.js';

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export function preflight() {
  return corsOptions();
}

export async function publicBot(request, env, ctx, params) {
  const row = await env.DB.prepare('SELECT id, name, greeting, brand, active FROM bots WHERE id = ?').bind(params.id).first();
  if (!row || !row.active) return corsJson({ ok: false, error: 'Bot not found' }, { status: 404 });
  // F12: public branding only — safe to cache at the edge/browser for 5 minutes
  // (saves D1 reads on every page that embeds the widget; changes propagate ≤5 min).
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

  // Abuse protection (per network + per chat session, resets daily).
  const ip = getClientIp(request);
  if ((await limitRemaining(env, 'chat:ip:' + ip, LIMITS.chatsPerIp)) <= 0) {
    return corsJson({ ok: false, error: 'Too many messages from this network today. Please try again tomorrow or contact us directly.' }, { status: 429 });
  }
  if ((await limitRemaining(env, 'chat:s:' + sessionId, LIMITS.chatsPerSession)) <= 0) {
    return corsJson({ ok: false, error: 'Daily message limit for this chat reached. Please try again tomorrow or contact us directly.' }, { status: 429 });
  }
  await incrLimit(env, 'chat:ip:' + ip);
  await incrLimit(env, 'chat:s:' + sessionId);
  ctx.waitUntil(pruneStale(env)); // occasional cleanup of stale limit/session rows

  const providerRow = await resolveEmbeddingProvider(env, bot);
  const plan = await planAnswer(env, bot, message, providerRow);
  const started = Date.now();

  const convId = await ensureConversation(env, bot.id, sessionId, 'web');

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const send = (obj) => writer.write(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));

  ctx.waitUntil((async () => {
    let finalLayer = plan.mode;
    try {
      await send({ type: 'meta', layer: plan.mode, sources: plan.sources || [], backend: plan.backend || null, note: plan.note || null });
      let text = plan.text || '';
      if (plan.mode === 'L3') {
        try {
          for await (const tok of streamTokens(env, plan.provider, { messages: plan.messages })) {
            text += tok;
            await send({ type: 'token', t: tok });
          }
          text = text.trim();
          if (!text) {
            text = plan.fallback.text;
            finalLayer = 'L2';
            await send({ type: 'token', t: text });
          }
        } catch (e) {
          text = plan.fallback.text;
          finalLayer = 'L2';
          await send({ type: 'token', t: text });
          await send({ type: 'notice', message: 'The AI brain was unreachable, so I answered from stored knowledge.' });
        }
      } else {
        await send({ type: 'token', t: text });
      }
      const latencyMs = Date.now() - started;
      await send({ type: 'done', layer: finalLayer, latencyMs, leadOffer: !!plan.leadOffer });
      await logMessage(env, {
        botId: bot.id, conversationId: convId, sessionId, role: 'user',
        content: message, layer: finalLayer,
      });
      await logMessage(env, {
        botId: bot.id, conversationId: convId, sessionId, role: 'assistant',
        content: text, layer: finalLayer, sources: plan.sources || [], latencyMs,
      });
      await bumpUsage(env, { chats: 1, llm_calls: finalLayer === 'L3' ? 1 : 0 });
      await writer.close();
    } catch {
      try {
        await send({ type: 'error', message: 'Something went wrong. Please try again.' });
        await writer.close();
      } catch { /* stream already closed */ }
    }
  })());

  return new Response(readable, { headers: SSE_HEADERS });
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
  // Session IDs come from the client, so also cap per network — otherwise a
  // script could rotate sessionIds and flood the leads inbox (F-06).
  const leadIp = getClientIp(request);
  if ((await limitRemaining(env, 'lead:ip:' + leadIp, LIMITS.leadsPerIp)) <= 0) {
    return corsJson({ ok: false, error: 'Too many requests from this network today. Please contact us directly instead.' }, { status: 429 });
  }
  await incrLimit(env, 'lead:ip:' + leadIp);

  const convId = await ensureConversation(env, bot.id, sessionId, 'web');
  await env.DB.prepare('INSERT INTO leads (bot_id, conversation_id, session_id, name, email, phone, question, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(bot.id, convId, sessionId, name || null, email || null, phone || null, question || null, nowIso()).run();
  await bumpUsage(env, { leads: 1 });
  return corsJson({ ok: true });
}
