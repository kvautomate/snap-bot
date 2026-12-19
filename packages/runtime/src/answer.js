// SNAP v2 — the answer pipeline. Bridges the pure flow executor (shared) to
// the runtime: retrieval over the vector store, live data, guarded SQL, the
// LLM tool loop, conversation memory, logging and SSE streaming.
//
// The v1 Cascade engine is now the preset flow; this module supplies its
// runtime behavior through the `deps` object.

import { nowIso, parseJson, searchTerms, fillTemplate, httpError } from '../../shared/src/util.js';
import { executeFlow, handoffText } from '../../shared/src/executor.js';
import { evalCondition } from '../../shared/src/flows.js';
import { embedOne } from '../../shared/src/embeddings.js';
import { hybridSelect, lexicalScore, loadVectors, topK, keywordAnswer, invalidateCache } from '../../shared/src/retrieval.js';
import { resolveProvider, streamTokens, chatOnce } from '../../shared/src/providers.js';
import { cascadePresetFlow } from '../../shared/src/flows.js';
import { lookup, CONNECTION_TYPES } from '../../shared/src/connectors.js';
import { listProviders, getBot, resolveEmbeddingProvider } from './ingest-core.js';
import { searchChunks, searchStorm, ftsChunks, vectorizeAvailable } from './store.js';
import { llmAnswerWithTools } from './tools-runtime.js';
import { ensureConversation, recentTurns, rollingSummary, logMessage } from './memory.js';
import { decryptSecret } from './auth.js';
import { bumpUsage } from './db.js';

// Threshold calibration (v1, documented in the plan §4.3): the offline hashing
// embedder produces keyword-overlap cosines on a smaller scale than true
// semantic embeddings, so thresholds are calibrated per backend. Hybrid mode
// adds lexical overlap (0..1), which lifts the effective score in hash mode.
function calibratedThreshold(threshold, hashMode) {
  if (!hashMode) return threshold;
  return Math.min(threshold * 0.45 + 0.15, 0.5);
}

export async function buildDeps(env, bot, { channel = 'web', sessionId = '', history = [], summary = '', llmProvider = null, onToken = null } = {}) {
  const providerRow = await resolveEmbeddingProvider(env, bot);
  const hashMode = (await probeBackend(env, bot, providerRow)) === 'hash';

  return {
    history,
    summary,

    async matchStorm(b, question) {
      const cfg = b.cascade || {};
      const th = cfg.stormThreshold ?? 0.88;
      const emb = await embedOne(env, b, question, providerRow);
      const hits = await searchStorm(env, b.id, emb, { topK: 1 });
      if (hits.length) {
        const score = hits[0].score;
        const effective = emb.backend === 'hash' ? Math.min(th * 0.85, 0.8) : th;
        if (score >= effective) {
          return { match: true, q: hits[0].row.question, a: hits[0].row.answer, score: Math.round(score * 1000) / 1000, backend: emb.backend };
        }
      }
      // dims mismatch / backend fallback: keyword FAQ matching (v1 A2)
      const stormRows = await loadVectors(env, b.id, 'storm');
      const kw = keywordAnswer(question, stormRows, []);
      if (kw && kw.mode === 'L1') return { match: true, q: kw.row.question, a: kw.row.answer, score: null, backend: 'keyword-fallback' };
      return { match: false };
    },

    async searchKnowledge(b, question, { topK = 5, threshold = null } = {}) {
      const cfg = b.cascade || {};
      const th = threshold != null ? threshold : (cfg.retrievalThreshold ?? 0.75);
      const emb = await embedOne(env, b, question, providerRow);
      const vectorRows = await searchChunks(env, b.id, emb, { topK: topK * 2 });
      const ftsRows = await ftsChunks(env, b.id, question, { topK: topK * 2 });
      const fused = hybridSelect(question, vectorRows, ftsRows, { topK });
      if (!fused.length) return { tops: [], hasContext: false, topScore: 0, sources: [], backend: emb.backend };
      const top = fused[0];
      const lex = lexicalScore(question, top.row.text || '');
      // Keyword-fallback mode: the query backend produced no vector candidates
      // (dims mismatch — e.g. a v1 hash store vs a now-available Workers AI
      // backend) or the backend itself is the offline hash embedder. Calibrate
      // thresholds and scores for the lexical scale in both cases.
      const keywordMode = vectorRows.length === 0 || emb.backend === 'hash';
      const topScore = keywordMode ? Math.max(top.score, lex) : top.score;
      const effective = calibratedThreshold(th, keywordMode);
      const hasContext = topScore >= effective;
      const sources = fused.slice(0, 3).map((t) => ({
        title: t.row.title || 'Knowledge',
        url: t.row.url || null,
        score: Math.round((t.score || 0) * 1000) / 1000,
      }));
      return { tops: fused, hasContext, topScore, sources, backend: emb.backend };
    },

    async queryLive(b, question) {
      const intents = parseJson(b.live_intents, []) || [];
      const ql = String(question).toLowerCase();
      for (const intent of intents) {
        const kws = (intent.keywords || []).map((k) => String(k).toLowerCase().trim()).filter(Boolean);
        if (!kws.length || !kws.some((k) => ql.includes(k))) continue;
        const conn = await env.DB.prepare('SELECT * FROM connections WHERE id = ? AND bot_id = ? AND enabled = 1')
          .bind(intent.connection_id || intent.connector_id, b.id).first();
        if (!conn) continue;
        const cfg = parseJson(await decryptSecret(env, conn.config_enc), {});
        const terms = searchTerms(question, kws);
        const res = await lookup(conn.type, cfg, terms, {});
        if (res.ok && res.rows.length) {
          const render = (row) => (intent.template && intent.template.trim()
            ? fillTemplate(intent.template, row)
            : `${row.key}: ${row.value}${row.url ? '\n' + row.url : ''}`);
          const text = [render(res.rows[0]), ...res.rows.slice(1, 4).map(render)].join('\n');
          return { count: res.rows.length, text, source: conn.label || (CONNECTION_TYPES[conn.type] || {}).label || conn.type, backend: 'live:' + conn.type };
        }
        if (!res.ok) {
          return { count: 0, text: '', source: null, error: `Live data source "${conn.label || conn.type}" was unreachable (${String(res.error || 'unknown').slice(0, 120)}), so I answered from stored knowledge instead.` };
        }
      }
      return { count: 0, text: '', source: null };
    },

    async sqlQuery(b, connectionId, question) {
      const conn = await env.DB.prepare('SELECT * FROM connections WHERE id = ? AND bot_id = ? AND enabled = 1')
        .bind(connectionId, b.id).first();
      if (!conn) return { count: 0, text: '', error: 'Connection not found.' };
      const cfg = parseJson(await decryptSecret(env, conn.config_enc), {});
      const { sqlSystemPrompt, guardSql } = await import('../../shared/src/sqlguard.js');
      const provs = await listProviders(env, true);
      const llm = resolveProvider(provs, b);
      if (!llm) return { count: 0, text: '', error: 'No LLM provider configured for NL→SQL.' };
      const g = await chatOnce(env, llm, {
        messages: [
          { role: 'system', content: sqlSystemPrompt(cfg.schema || '[]', conn.type === 'd1' ? 'sqlite' : conn.type) },
          { role: 'user', content: String(question).slice(0, 500) },
        ],
        maxTokens: 300,
        temperature: 0,
      });
      const guarded = guardSql(g.text, parseJson(cfg.schema, []));
      if (!guarded.ok) return { count: 0, text: '', sql: g.text.slice(0, 200), error: guarded.error };
      const { guardedSql } = await import('../../shared/src/connectors.js');
      const res = await guardedSql(conn.type, cfg, guarded.sql, []);
      if (!res.ok) return { count: 0, text: '', sql: guarded.sql, error: res.error };
      await bumpUsage(env, { tool_calls: 1 });
      const lines = res.rows.slice(0, 20).map((r) => Object.entries(r).slice(0, 6).map(([k, v]) => `${k}: ${v}`).join(', '));
      return { count: res.rows.length, text: lines.join('\n') || 'No rows returned.', sql: guarded.sql };
    },

    async llmAnswer(b, question, state, cfg) {
      return llmAnswerWithTools(env, b, { history, summary }, state, {
        persona: cfg.persona,
        useTools: cfg.useTools,
        maxToolCalls: cfg.maxToolCalls,
        onToken: onToken || cfg.onToken || null,
      }, { bumpUsageFn: (f) => bumpUsage(env, f) });
    },

    async webhook(url, body) {
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        return { ok: r.ok };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },

    async email(to, subject, text) {
      try {
        const s = await env.DB.prepare("SELECT value FROM settings WHERE key = 'resend_api_key_enc'").first();
        if (!s || !s.value) return { ok: false, error: 'No Resend API key configured (Settings → Integrations).' };
        const apiKey = await decryptSecret(env, s.value);
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'SNAP <onboarding@resend.dev>', to: [to], subject, text }),
          signal: AbortSignal.timeout(10000),
        });
        return { ok: r.ok };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },
  };
}

// Probe which embedding backend will serve this question (for calibration).
async function probeBackend(env, bot, providerRow) {
  if (bot.embedding_provider === 'hash') return 'hash';
  if (providerRow) return providerRow.kind === 'openai' ? 'openai' : providerRow.kind;
  if (env.AI) return 'workers-ai';
  return 'hash';
}

// Resolve the flow a bot runs: stored flow_json, else the Cascade preset.
export function botFlow(bot) {
  return bot.flow_json || cascadePresetFlow();
}

// One full answer (non-streaming) — channels, admin try-it, benchmark, debug.
export async function answerOnce(env, bot, question, {
  sessionId = 'admin-try', channel = 'web', log = true, withTrace = false,
} = {}) {
  const started = Date.now();
  const conv = log ? await ensureConversation(env, bot.id, sessionId, channel) : { id: null, summary: '' };
  const history = log ? await recentTurns(env, bot, conv.id) : [];
  const provs = await listProviders(env, true);
  const llm = resolveProvider(provs, bot);
  const summary = log ? await rollingSummary(env, bot, conv.id, conv.summary, llm) : '';

  const flow = botFlow(bot);
  const deps = await buildDeps(env, bot, { channel, sessionId, history, summary, llmProvider: llm });
  const result = await executeFlow(flow, deps, { bot, question, channel, sessionId, history });

  const latencyMs = Date.now() - started;
  if (log) {
    await logMessage(env, {
      botId: bot.id, conversationId: conv.id, sessionId, channel,
      role: 'user', content: question, layer: result.layer,
    });
    await logMessage(env, {
      botId: bot.id, conversationId: conv.id, sessionId, channel,
      role: 'assistant', content: result.reply, layer: result.layer,
      sources: result.sources, trace: withTrace ? result.trace : null, latencyMs,
    });
    await bumpUsage(env, { chats: 1, llm_calls: result.layer === 'L3' ? 1 : 0 });
  }
  return withTrace
    ? { ...result, latencyMs, conversationId: conv.id || null }
    : { ...result, latencyMs };
}

// SSE streaming answer for the widget / chat page (ported from v1's structure,
// now flow-driven). Returns a Response with an SSE body.
export async function answerStream(env, ctx, bot, { sessionId, message, channel = 'web' }) {
  const started = Date.now();
  const conv = await ensureConversation(env, bot.id, sessionId, channel);
  const history = await recentTurns(env, bot, conv.id);
  const provs = await listProviders(env, true);
  const llm = resolveProvider(provs, bot);
  const summary = await rollingSummary(env, bot, conv.id, conv.summary, llm);

  const flow = botFlow(bot);
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const send = (obj) => writer.write(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));

  const depsPromise = buildDeps(env, bot, {
    channel, sessionId, history, summary, llmProvider: llm,
    onToken: (tok) => send({ type: 'token', t: tok }).catch(() => {}),
  });

  ctx.waitUntil((async () => {
    let result = null;
    try {
      const deps = await depsPromise;
      result = await executeFlow(flow, deps, { bot, question: message, channel, sessionId, history }, {
        onToken: (tok) => send({ type: 'token', t: tok }).catch(() => {}),
      });
      const latencyMs = Date.now() - started;
      await send({
        type: 'done', layer: result.layer, latencyMs,
        leadOffer: !!result.leadOffer,
        sources: result.sources || [],
        note: result.note || null,
        backend: result.backend || null,
      });
      await logMessage(env, {
        botId: bot.id, conversationId: conv.id, sessionId, channel,
        role: 'user', content: message, layer: result.layer,
      });
      await logMessage(env, {
        botId: bot.id, conversationId: conv.id, sessionId, channel,
        role: 'assistant', content: result.reply, layer: result.layer,
        sources: result.sources || [], latencyMs,
      });
      await bumpUsage(env, { chats: 1, llm_calls: result.layer === 'L3' ? 1 : 0 });
      await writer.close();
    } catch (e) {
      try {
        await send({ type: 'error', message: 'Something went wrong. Please try again.' });
        await writer.close();
      } catch { /* stream already closed */ }
    }
  })());

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

export { invalidateCache };
