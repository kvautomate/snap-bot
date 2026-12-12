// SNAP — WhatsApp Cloud API webhook (Premium channel).
//
// Setup (Dashboard → Deploy → WhatsApp):
//   1. Meta business app → WhatsApp product → get the phone-number ID
//   2. Paste number ID + access token + choose a verify token here
//   3. In Meta: callback URL = https://YOUR-WORKER.workers.dev/api/whatsapp,
//      verify token = the value you chose, subscribe to "messages"
//   4. Paste the Meta APP SECRET (App Settings → Basic) — REQUIRED. Every
//      delivery is verified against X-Hub-Signature-256 (HMAC-SHA256) and
//      unsigned/forged requests are rejected with 401; without the app secret
//      the webhook is inactive entirely (D7).
// Inbound messages are answered by the same Cascade engine as the website
// widget. Free tier: 1,000 service messages/month per number (Meta pricing).

import { json, nowIso, fetchWithTimeout } from '../util.js';
import { getSettings } from '../db.js';
import { decryptSecret } from '../auth.js';
import { parseBot, answerOnce } from '../cascade.js';
import { pruneStale, limitRemaining, incrLimit, LIMITS } from '../ratelimit.js';

export async function verify(request, env, ctx, params, url) {
  const s = await getSettings(env);
  const mode = url.searchParams.get('hub.mode') || '';
  const token = url.searchParams.get('hub.verify_token') || '';
  const challenge = url.searchParams.get('hub.challenge') || '';
  if (mode === 'subscribe' && s.wa_verify_token && token === s.wa_verify_token) {
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

// --- X-Hub-Signature-256 verification (Meta signs every delivery with the
// app secret: "sha256=" + hex(HMAC-SHA256(app_secret, raw_body))) ---

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (x) => x.toString(16).padStart(2, '0')).join('');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function inbound(request, env, ctx) {
  const raw = await request.text();
  let body = {};
  try { body = JSON.parse(raw); } catch { /* non-JSON body → no messages to process */ }

  const s = await getSettings(env);
  const appSecret = s.wa_app_secret_enc ? await decryptSecret(env, s.wa_app_secret_enc) : null;
  // D7: no app secret configured → the webhook is inactive. Processing
  // unsigned deliveries would let anyone inject fake visitor messages.
  if (!appSecret) {
    return json({ ok: false, error: 'WhatsApp webhook inactive — save the Meta app secret on the Deploy page first.' }, { status: 401 });
  }
  const header = request.headers.get('X-Hub-Signature-256') || '';
  const expected = await hmacSha256Hex(appSecret, raw);
  if (!safeEqualHex(header.toLowerCase(), 'sha256=' + expected)) {
    return json({ ok: false, error: 'Invalid signature.' }, { status: 401 });
  }

  const value = body && body.entry && body.entry[0] && body.entry[0].changes && body.entry[0].changes[0] && body.entry[0].changes[0].value;
  const msg = value && value.messages && value.messages[0];
  // Acknowledge immediately (Meta requires a fast 200), process async.
  ctx.waitUntil(pruneStale(env));
  ctx.waitUntil(processInbound(env, value, msg).catch(() => {}));
  return json({ ok: true });
}

async function processInbound(env, value, msg) {
  if (!msg || msg.type !== 'text' || !msg.text || !msg.text.body) return;
  const phoneNumberId = value && value.metadata && value.metadata.phone_number_id;
  const settings = await getSettings(env);

  let botRow = null;
  if (phoneNumberId) {
    botRow = await env.DB.prepare('SELECT * FROM bots WHERE whatsapp_number_id = ? AND active = 1').bind(phoneNumberId).first();
  }
  if (!botRow && settings.wa_bot_id) {
    botRow = await env.DB.prepare('SELECT * FROM bots WHERE id = ? AND active = 1').bind(settings.wa_bot_id).first();
  }
  if (!botRow) return; // no bot mapped for this number yet

  const token = await decryptSecret(env, settings.wa_token);
  if (!token) return; // WhatsApp not fully configured

  // D7: per-sender daily cap — one number cannot flood the bot (and its
  // LLM/Neuron budget) with messages.
  const senderKey = 'wa:sender:' + String(msg.from || 'unknown');
  if ((await limitRemaining(env, senderKey, LIMITS.waPerSender)) <= 0) return;
  await incrLimit(env, senderKey);

  const bot = parseBot(botRow);
  const answer = await answerOnce(env, bot, msg.text.body, { sessionId: 'wa:' + msg.from, channel: 'whatsapp' });

  await fetchWithTimeout(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId || '')}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: msg.from,
      type: 'text',
      text: { body: answer.text.slice(0, 4096) },
    }),
  }, 20000);
}
