// SNAP v2 — channel adapter kit (pure payload shaping, unit-tested).
//
// Every channel implements the same adapter interface (channels/*.js in the
// runtime):
//   verifySignature(request, rawBody, credentials) -> true/false
//   parseInbound(body) -> { sender, text } | null
//   formatReply(text) -> string            (platform formatting limits)
//   sendReply(credentials, sender, text)   (async, POSTs to the platform)
//
// The pure parts (parsing/formatting) live here so they are unit-testable;
// the send/verify parts live in the runtime channel modules.

export const CHANNELS = {
  web: { label: 'Website widget', maxText: 4096 },
  whatsapp: { label: 'WhatsApp', maxText: 4096 },
  telegram: { label: 'Telegram', maxText: 4096 },
  slack: { label: 'Slack', maxText: 4000 },
  discord: { label: 'Discord', maxText: 2000 },
  messenger: { label: 'Messenger / Instagram', maxText: 2000 },
};

// --- WhatsApp Cloud API (Meta) ---

export function waParse(body) {
  const value = body && body.entry && body.entry[0] && body.entry[0].changes && body.entry[0].changes[0] && body.entry[0].changes[0].value;
  const msg = value && value.messages && value.messages[0];
  if (!msg || msg.type !== 'text' || !msg.text || !msg.text.body) return null;
  return {
    sender: String(msg.from || ''),
    text: String(msg.text.body || ''),
    phoneNumberId: String((value && value.metadata && value.metadata.phone_number_id) || ''),
  };
}

export function waReplyBody(to, text) {
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body: String(text || '').slice(0, 4096) },
  };
}

// --- Telegram Bot API ---

// webhook update → { sender: chat.id, text }
export function tgParse(body) {
  const msg = body && (body.message || body.edited_message);
  if (!msg || !msg.chat || (msg.chat.type !== 'private' && msg.chat.type !== 'group' && msg.chat.type !== 'supergroup')) return null;
  const text = String(msg.text || msg.caption || '').trim();
  if (!text || text.startsWith('/')) return null;
  return { sender: String(msg.chat.id), text, threadId: msg.message_thread_id || null };
}

export function tgReplyBody(chatId, text, threadId) {
  const b = {
    chat_id: chatId,
    text: String(text || '').slice(0, 4096),
    parse_mode: 'Markdown',
    link_preview_options: { is_disabled: true },
  };
  if (threadId) b.message_thread_id = threadId;
  return b;
}

// --- Slack Events API ---

// event → { sender: channel (with thread), text }; returns {challenge} handling upstream.
export function slackParse(body) {
  const ev = body && body.event;
  if (!ev) return null;
  if (ev.type === 'app_mention' && ev.channel) {
    const text = String(ev.text || '').replace(/<@[A-Z0-9]+>/gi, '').trim();
    if (!text) return null;
    return { sender: ev.channel, text, threadTs: ev.thread_ts || ev.ts || null, team: ev.team || null };
  }
  if (ev.type === 'message' && ev.channel && !ev.subtype && !ev.bot_id) {
    const text = String(ev.text || '').trim();
    if (!text || text.startsWith('<@')) return null;
    return { sender: ev.channel, text, threadTs: ev.thread_ts || ev.ts || null, team: ev.team || null };
  }
  return null;
}

export function slackReplyBody(channel, text, threadTs) {
  const b = { channel, text: String(text || '').slice(0, 4000) };
  if (threadTs) b.thread_ts = threadTs;
  return b;
}

// --- Discord interactions ---

// interaction body → { sender: interaction id (for webhook followup), text }
export function dcParse(body) {
  if (!body || typeof body.type !== 'number') return null;
  if (body.type === 1) return { ping: true };
  const opt = body.data && body.data.options && body.data.options[0];
  const text = String((opt && opt.value) || '').trim();
  if (!text) return null;
  return {
    sender: String(body.id),
    token: String(body.token || ''),
    applicationId: String(body.application_id || ''),
    text,
    member: body.member && body.member.user ? body.member.user.id : (body.user && body.user.id) || 'unknown',
  };
}

// Discord reply via interaction webhook followup (no bot token needed).
export function dcFollowupUrl(applicationId, interactionToken) {
  return `https://discord.com/api/v10/interactions/${applicationId}/${interactionToken}/callback`;
}

export function dcReplyBody(text) {
  return {
    type: 4,
    data: { content: String(text || '').slice(0, 2000) },
  };
}

// --- Messenger (Meta) ---

export function msParse(body) {
  const entry = body && body.entry && body.entry[0];
  const msg = entry && entry.messaging && entry.messaging[0];
  if (!msg || !msg.message || msg.message.is_echo) return null;
  const text = String((msg.message && msg.message.text) || '').trim();
  const sender = msg.sender && msg.sender.id;
  if (!text || !sender) return null;
  return { sender: String(sender), text, pageId: String((entry && entry.id) || '') };
}

export function msReplyBody(recipientId, text) {
  return {
    recipient: { id: recipientId },
    messaging_type: 'RESPONSE',
    message: { text: String(text || '').slice(0, 2000) },
  };
}

// Central formatting: strip markdown decorations channels cannot render.
export function formatForChannel(text, channel) {
  const meta = CHANNELS[channel] || { maxText: 4096 };
  let out = String(text || '');
  if (channel === 'whatsapp' || channel === 'telegram') {
    // keep **bold** → *bold* for WhatsApp; Telegram uses the same markdown
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
  } else if (channel === 'slack') {
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
    out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<$2|$1>');
  } else if (channel === 'discord' || channel === 'messenger' || channel === 'web-others') {
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, channel === 'discord' ? '[$1](<$2>)' : '$1 ($2)');
  }
  return out.slice(0, meta.maxText);
}
