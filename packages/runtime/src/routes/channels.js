// SNAP v2 — channel webhooks. One adapter file per network, all mounted under
// /api/channel/:channel. Signature verification is mandatory: unsigned or
// forged deliveries are rejected 401 (carried over from v1's WhatsApp model).

import { json, nowIso, fetchWithTimeout, hmacSha256Hex, safeEqualHex } from '../../../shared/src/util.js';
import {
  CHANNELS, waParse, waReplyBody, tgParse, tgReplyBody, slackParse, slackReplyBody,
  dcParse, dcFollowupUrl, dcReplyBody, msParse, msReplyBody, formatForChannel,
} from '../../../shared/src/channels-kit.js';
import { getSettings } from '../db.js';
import { decryptSecret } from '../auth.js';
import { parseBot, getBot } from '../ingest-core.js';
import { answerOnce } from '../answer.js';
import { limitRemaining, incrLimit, LIMITS } from '../ratelimit.js';

const GRAPH_WA = 'https://graph.facebook.com/v21.0';

// ---------- shared flow: find bot → answer → send ----------

async function channelAnswer(env, ctx, channel, sender, text, { botId, sessionIdPrefix, senderKey }) {
  if ((await limitRemaining(env, senderKey, LIMITS.waPerSender)) <= 0) return;
  await incrLimit(env, senderKey);

  const botRow = botId
    ? await env.DB.prepare('SELECT * FROM bots WHERE id = ? AND active = 1').bind(botId).first()
    : null;
  if (!botRow) return;
  const bot = parseBot(botRow);
  const result = await answerOnce(env, bot, text, { sessionId: sessionIdPrefix + sender, channel, log: true });
  return result.reply;
}

async function sendTelegram(token, body) {
  await fetchWithTimeout(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 20000);
}

async function sendSlack(token, body) {
  await fetchWithTimeout('https://slack.com/api/chat.postMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  }, 20000);
}

async function sendDiscordFollowup(applicationId, token, body) {
  await fetchWithTimeout(dcFollowupUrl(applicationId, token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 20000);
}

async function sendMessenger(pageToken, body) {
  await fetchWithTimeout(`${GRAPH_WA}/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 20000);
}

// ---------- WhatsApp (per-bot via phone-number id; ported from v1) ----------

export async function whatsappVerify(request, env, ctx, params, url) {
  const s = await getSettings(env);
  const mode = url.searchParams.get('hub.mode') || '';
  const token = url.searchParams.get('hub.verify_token') || '';
  const challenge = url.searchParams.get('hub.challenge') || '';
  if (mode === 'subscribe' && s.wa_verify_token && token === s.wa_verify_token) {
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

export async function whatsappInbound(request, env, ctx) {
  const raw = await request.text();
  let body = {};
  try { body = JSON.parse(raw); } catch { /* non-JSON */ }

  const s = await getSettings(env);
  const appSecret = s.wa_app_secret_enc ? await decryptSecret(env, s.wa_app_secret_enc) : null;
  if (!appSecret) return json({ ok: false, error: 'WhatsApp webhook inactive — save the Meta app secret in Channels first.' }, { status: 401 });
  const header = request.headers.get('X-Hub-Signature-256') || '';
  const expected = await hmacSha256Hex(appSecret, raw);
  if (!safeEqualHex(header.toLowerCase(), 'sha256=' + expected)) {
    return json({ ok: false, error: 'Invalid signature.' }, { status: 401 });
  }

  const parsed = waParse(body);
  ctx.waitUntil(pruneStaleSafe(env));
  if (parsed) {
    ctx.waitUntil((async () => {
      let botRow = parsed.phoneNumberId
        ? await env.DB.prepare('SELECT * FROM bots WHERE whatsapp_number_id = ? AND active = 1').bind(parsed.phoneNumberId).first()
        : null;
      if (!botRow && s.wa_bot_id) {
        botRow = await env.DB.prepare('SELECT * FROM bots WHERE id = ? AND active = 1').bind(s.wa_bot_id).first();
      }
      if (!botRow) return;
      const token = s.wa_token_enc ? await decryptSecret(env, s.wa_token_enc) : null;
      if (!token) return;
      const reply = await channelAnswer(env, ctx, 'whatsapp', parsed.sender, parsed.text, {
        botId: botRow.id, sessionIdPrefix: 'wa:', senderKey: 'wa:sender:' + parsed.sender,
      });
      if (reply) {
        await sendWhatsAppText(parsed.phoneNumberId, token, parsed.sender, formatForChannel(reply, 'whatsapp'));
      }
    })().catch(() => {}));
  }
  return json({ ok: true });
}

async function sendWhatsAppText(phoneNumberId, token, to, text) {
  await fetchWithTimeout(`${GRAPH_WA}/${encodeURIComponent(phoneNumberId || '')}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(waReplyBody(to, text)),
  }, 20000);
}

// ---------- Telegram ----------

export async function telegramWebhook(request, env, ctx) {
  const raw = await request.text();
  const s = await getSettings(env);
  const secret = s.tg_secret ? String(s.tg_secret) : null;
  if (secret) {
    const header = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!safeEqualHex(header, secret)) return json({ ok: false, error: 'Invalid secret token.' }, { status: 401 });
  } else {
    // No secret configured → webhook inactive (same policy as WhatsApp v1).
    return json({ ok: false, error: 'Telegram webhook inactive — set the bot token in Channels first (then set the webhook).' }, { status: 401 });
  }
  let body = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }

  const parsed = tgParse(body);
  ctx.waitUntil(pruneStaleSafe(env));
  if (parsed) {
    ctx.waitUntil((async () => {
      const token = s.tg_token_enc ? await decryptSecret(env, s.tg_token_enc) : null;
      if (!token) return;
      const botId = s.tg_bot_id || (await defaultBotId(env));
      const reply = await channelAnswer(env, ctx, 'telegram', parsed.sender, parsed.text, {
        botId, sessionIdPrefix: 'tg:', senderKey: 'tg:sender:' + parsed.sender,
      });
      if (reply) await sendTelegram(token, tgReplyBody(parsed.sender, formatForChannel(reply, 'telegram'), parsed.threadId));
    })().catch(() => {}));
  }
  return json({ ok: true });
}

// ---------- Slack ----------

export async function slackWebhook(request, env, ctx) {
  const raw = await request.text();
  let body = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }

  // Slack URL verification handshake
  if (body.type === 'url_verification') {
    return json({ challenge: String(body.challenge || '') });
  }

  const s = await getSettings(env);
  const signingSecret = s.slack_signing_secret_enc ? await decryptSecret(env, s.slack_signing_secret_enc) : null;
  if (!signingSecret) {
    return json({ ok: false, error: 'Slack webhook inactive — save the signing secret in Channels first.' }, { status: 401 });
  }
  const ts = request.headers.get('X-Slack-Request-Timestamp') || '';
  const sig = request.headers.get('X-Slack-Signature') || '';
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
    return json({ ok: false, error: 'Stale or missing timestamp.' }, { status: 401 });
  }
  const base = 'v0:' + ts + ':' + raw;
  const expected = 'v0=' + (await hmacSha256Hex(signingSecret, base));
  if (!safeEqualHex(sig.toLowerCase(), expected)) {
    return json({ ok: false, error: 'Invalid signature.' }, { status: 401 });
  }

  const parsed = slackParse(body);
  ctx.waitUntil(pruneStaleSafe(env));
  if (parsed) {
    ctx.waitUntil((async () => {
      const token = s.slack_token_enc ? await decryptSecret(env, s.slack_token_enc) : null;
      if (!token) return;
      const botId = s.slack_bot_id || (await defaultBotId(env));
      const reply = await channelAnswer(env, ctx, 'slack', parsed.sender, parsed.text, {
        botId, sessionIdPrefix: 'slack:' + parsed.sender + ':', senderKey: 'slack:sender:' + parsed.sender,
      });
      if (reply) await sendSlack(token, slackReplyBody(parsed.sender, formatForChannel(reply, 'slack'), parsed.threadTs));
    })().catch(() => {}));
  }
  return json({ ok: true });
}

// ---------- Discord (interactions endpoint, Ed25519 verified) ----------

export async function discordWebhook(request, env, ctx) {
  const raw = await request.text();
  const s = await getSettings(env);
  const publicKey = s.dc_public_key ? String(s.dc_public_key) : null;
  if (publicKey) {
    const signature = request.headers.get('X-Signature-Ed25519') || '';
    const timestamp = request.headers.get('X-Signature-Timestamp') || '';
    if (!signature || !timestamp) return new Response('Unauthorized', { status: 401 });
    const ok = await verifyEd25519(publicKey, timestamp + raw, signature).catch(() => false);
    if (!ok) return new Response('Unauthorized', { status: 401 });
  }
  let body = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }

  // PING handshake
  if (body.type === 1) return json({ type: 1 });

  const parsed = dcParse(body);
  ctx.waitUntil(pruneStaleSafe(env));
  if (parsed && !parsed.ping) {
    ctx.waitUntil((async () => {
      const botId = s.dc_bot_id || (await defaultBotId(env));
      const reply = await channelAnswer(env, ctx, 'discord', parsed.member, parsed.text, {
        botId, sessionIdPrefix: 'dc:', senderKey: 'dc:sender:' + parsed.member,
      });
      if (reply && parsed.applicationId && parsed.token) {
        await sendDiscordFollowup(parsed.applicationId, parsed.token, dcReplyBody(formatForChannel(reply, 'discord')));
      }
    })().catch(() => {}));
  }
  // Acknowledge immediately; the reply arrives via the followup webhook.
  return json({ type: 5 }); // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
}

async function verifyEd25519(publicKeyHex, message, signatureHex) {
  const { ed25519 } = await import('@noble/ed25519');
  const { sha512 } = await import('@noble/hashes/sha512');
  ed25519.utils.sha512Sync = (...m) => sha512(ed25519.utils.concatBytes(...m));
  const sig = hexToBytes(signatureHex);
  const pub = hexToBytes(publicKeyHex);
  return ed25519.verify(sig, new TextEncoder().encode(message), pub);
}

function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ---------- Messenger / Instagram ----------

export async function messengerVerify(request, env, ctx, params, url) {
  const s = await getSettings(env);
  const mode = url.searchParams.get('hub.mode') || '';
  const token = url.searchParams.get('hub.verify_token') || '';
  const challenge = url.searchParams.get('hub.challenge') || '';
  if (mode === 'subscribe' && s.ms_verify_token && token === s.ms_verify_token) {
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

export async function messengerWebhook(request, env, ctx) {
  const raw = await request.text();
  let body = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }

  const s = await getSettings(env);
  const appSecret = s.ms_app_secret_enc ? await decryptSecret(env, s.ms_app_secret_enc) : null;
  if (!appSecret) return json({ ok: false, error: 'Messenger webhook inactive — save the Meta app secret in Channels first.' }, { status: 401 });
  const header = request.headers.get('X-Hub-Signature-256') || '';
  const expected = await hmacSha256Hex(appSecret, raw);
  if (!safeEqualHex(header.toLowerCase(), 'sha256=' + expected)) {
    return json({ ok: false, error: 'Invalid signature.' }, { status: 401 });
  }

  const parsed = msParse(body);
  ctx.waitUntil(pruneStaleSafe(env));
  if (parsed) {
    ctx.waitUntil((async () => {
      const pageToken = s.ms_page_token_enc ? await decryptSecret(env, s.ms_page_token_enc) : null;
      if (!pageToken) return;
      const botId = s.ms_bot_id || (await defaultBotId(env));
      const reply = await channelAnswer(env, ctx, 'messenger', parsed.sender, parsed.text, {
        botId, sessionIdPrefix: 'ms:', senderKey: 'ms:sender:' + parsed.sender,
      });
      if (reply) await sendMessenger(pageToken, msReplyBody(parsed.sender, formatForChannel(reply, 'messenger')));
    })().catch(() => {}));
  }
  return json({ ok: true });
}

// ---------- helpers ----------

async function defaultBotId(env) {
  const row = await env.DB.prepare('SELECT id FROM bots WHERE active = 1 ORDER BY created_at LIMIT 1').first();
  return row ? row.id : null;
}

async function pruneStaleSafe(env) {
  const { pruneStale } = await import('../ratelimit.js');
  await pruneStale(env);
}
