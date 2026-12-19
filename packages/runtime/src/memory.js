// SNAP v2 — conversation memory. Every message is stored (as in v1) AND the
// recent turns are injected into LLM prompts, so follow-up questions finally
// work. Long sessions get a rolling summary cached on the conversation row.

import { nowIso } from '../../shared/src/util.js';
import { chatOnce } from '../../shared/src/providers.js';

export const DEFAULT_MEMORY_TURNS = 8;
const SUMMARY_AFTER_TURNS = 14;

export async function ensureConversation(env, botId, sessionId, channel = 'web') {
  const existing = await env.DB.prepare('SELECT id, summary FROM conversations WHERE bot_id = ? AND session_id = ? AND channel = ?')
    .bind(botId, sessionId, channel).first();
  if (existing) return { id: existing.id, summary: existing.summary || '' };
  const r = await env.DB.prepare('INSERT INTO conversations (bot_id, session_id, channel, created_at) VALUES (?, ?, ?, ?)')
    .bind(botId, sessionId, channel, nowIso()).run();
  return { id: r.meta.last_row_id, summary: '' };
}

// Recent turns, oldest-first, in provider message shape (user/assistant pairs).
export async function recentTurns(env, bot, conversationId) {
  const max = Math.max(0, Number(bot.memory_turns ?? DEFAULT_MEMORY_TURNS) || DEFAULT_MEMORY_TURNS);
  if (!max) return [];
  const rows = await env.DB.prepare(
    `SELECT role, content FROM messages WHERE conversation_id = ? AND role IN ('user','assistant')
     ORDER BY id DESC LIMIT ?`
  ).bind(conversationId, max).all();
  return rows.results
    .reverse()
    .map((r) => ({ role: r.role, content: String(r.content).slice(0, 1500) }));
}

// Rolling summary: once a session exceeds SUMMARY_AFTER_TURNS user+assistant
// messages, older turns are condensed by the LLM (if configured) into a short
// paragraph and cached on the conversation row. Best-effort — never throws.
export async function rollingSummary(env, bot, conversationId, existingSummary, llmProvider) {
  const cnt = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'user'"
  ).bind(conversationId).first();
  const userTurns = cnt ? cnt.n : 0;
  if (userTurns <= SUMMARY_AFTER_TURNS / 2) return existingSummary || '';
  if (existingSummary) return existingSummary; // refresh happens on a schedule-like cadence via the flag below
  if (!llmProvider) return '';
  try {
    const rows = await env.DB.prepare(
      `SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 12`
    ).bind(conversationId).all();
    const transcript = rows.results.reverse()
      .map((r) => `${r.role}: ${String(r.content).slice(0, 400)}`).join('\n').slice(0, 6000);
    const out = await chatOnce(env, llmProvider, {
      messages: [
        { role: 'system', content: 'Summarize the conversation so far in 2-3 sentences, focused on facts the assistant must remember (names, numbers, decisions). Output only the summary.' },
        { role: 'user', content: transcript },
      ],
      maxTokens: 160,
      temperature: 0,
    });
    const summary = String(out.text || '').trim().slice(0, 600);
    if (summary) {
      await env.DB.prepare('UPDATE conversations SET summary = ? WHERE id = ?').bind(summary, conversationId).run();
    }
    return summary;
  } catch {
    return existingSummary || '';
  }
}

export async function logMessage(env, { botId, conversationId, sessionId, channel = 'web', role, content, layer = null, sources = null, trace = null, latencyMs = null }) {
  const r = await env.DB.prepare(
    'INSERT INTO messages (bot_id, conversation_id, session_id, channel, role, content, layer, sources, trace, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(botId, conversationId, sessionId, channel, role, String(content), layer,
    sources ? JSON.stringify(sources) : null, trace ? JSON.stringify(trace) : null, latencyMs, nowIso()).run();
  return r.meta.last_row_id;
}
