// SNAP v2 — the flow executor. Interprets a flow JSON graph per incoming
// message. Pure: all side effects (retrieval, LLM, connectors, webhooks) come
// in through the `deps` object, so the whole engine is unit-testable and the
// debug trace works identically live and in tests.
//
// deps: {
//   matchStorm(bot, question) -> { match, q, a, score }
//   searchKnowledge(bot, question, {topK, threshold}) -> { tops, hasContext, topScore, sources }
//   queryLive(bot, question) -> { count, text, source }
//   sqlQuery(bot, connectionId, question) -> { count, text, sql, error? }
//   llmAnswer(bot, question, state, {persona, useTools, maxToolCalls, onToken}) -> { text }
//   webhook(url, body) -> { ok }
//   email(to, subject, text) -> { ok }
// }
//
// input: { bot, question, channel, sessionId, history? }
// result: { reply, sources, layer, leadOffer, trace, backend, note }

import { NODE_TYPES, evalCondition } from './flows.js';

const MAX_STEPS = 25;

function matchesRefuse(text, topics) {
  const t = String(text || '').toLowerCase();
  return (topics || []).find((r) => String(r).trim() && t.includes(String(r).toLowerCase().trim()));
}

export function handoffText() {
  return "I don't have a confident answer for that in the information I was given. I can connect you with the team — would you like to leave your contact details?";
}

export function refusalText() {
  return "I'm sorry, I can't help with that topic. Is there something else I can do for you?";
}

// Parse an edge from value "nodeId" or "nodeId:port".
function edgeFrom(flow, nodeId, port = '') {
  const want = port ? nodeId + ':' + port : nodeId;
  return (flow.edges || []).filter((e) => e.from === want);
}

function truthy(v) {
  return v === 'yes' || v === true || v === 1 || v === '1' || v === 'true';
}

export async function executeFlow(flow, deps, input, { onToken } = {}) {
  const { bot, question, channel, sessionId, history } = input;
  const trace = [];
  const state = {
    question: String(question || ''),
    channel: channel || 'web',
    sessionId: sessionId || '',
    refusal: false,
    stormMatch: false,
    storm: null,
    liveCount: 0,
    liveText: '',
    retrievedCount: 0,
    topScore: 0,
    hasContext: false,
    sources: [],
    retrieved: [],
    lastSql: null,
    reply: null,
  };

  const refusalTopic = matchesRefuse(question, bot.refuse_topics);
  if (refusalTopic) state.refusal = true;

  const nodesById = new Map((flow.nodes || []).map((n) => [n.id, n]));
  const triggers = (flow.nodes || []).filter((n) => n.type === 'trigger.channel');
  if (!triggers.length) {
    return { reply: handoffText(), sources: [], layer: 'L4', leadOffer: true, trace, backend: null, note: 'Flow has no trigger node — defaulting to handoff.' };
  }

  let current = triggers[0];
  let steps = 0;
  let result = { reply: null, sources: [], layer: null, leadOffer: false, backend: null, note: null };

  const finish = (layer, leadOffer, note) => {
    result.layer = layer;
    result.leadOffer = leadOffer || layer === 'L4';
    result.note = note || null;
    if (!result.reply) {
      result.reply = handoffText();
      result.leadOffer = true;
      result.layer = 'L4';
    }
    result.sources = state.sources.slice(0, 3);
    result.trace = trace;
    return result;
  };

  while (current && steps < MAX_STEPS) {
    steps++;
    const t0 = Date.now();
    const spec = NODE_TYPES[current.type] || { label: current.type };
    const step = { node: current.id, type: current.type, label: spec.label, ok: true, detail: '', ms: 0 };
    let nextPort = '';

    try {
      switch (current.type) {
        case 'trigger.channel': {
          const chans = String((current.config || {}).channels || '').split(',').map((x) => x.trim()).filter(Boolean);
          if (chans.length && !chans.includes(state.channel)) {
            step.ok = false;
            step.detail = 'Channel not allowed for this flow';
            return finish('L4', false, null);
          }
          step.detail = state.refusal ? 'refusal topic matched' : 'entered';
          nextPort = '';
          break;
        }
        case 'logic.condition': {
          const expr = (current.config || {}).expr || 'true';
          let val = false;
          try {
            val = evalCondition(expr, state);
            step.detail = expr + ' → ' + (val ? 'true' : 'false');
            nextPort = val ? 'true' : 'false';
          } catch (e) {
            step.ok = false;
            step.detail = String(e.message || e);
            nextPort = 'false';
          }
          break;
        }
        case 'knowledge.storm': {
          const r = await deps.matchStorm(bot, state.question);
          state.stormMatch = !!r.match;
          state.storm = r.match ? { q: r.q, a: r.a } : null;
          step.detail = r.match ? `matched (score ${r.score ?? ''})` : 'no match';
          break;
        }
        case 'knowledge.search': {
          const cfg = current.config || {};
          const r = await deps.searchKnowledge(bot, state.question, {
            topK: Number(cfg.topK) || 5,
            threshold: cfg.threshold !== undefined && String(cfg.threshold).trim() !== '' ? Number(cfg.threshold) : null,
          });
          state.retrieved = r.tops || [];
          state.hasContext = !!r.hasContext;
          state.topScore = r.topScore || 0;
          state.sources = r.sources || [];
          step.detail = r.hasContext
            ? `${(r.tops || []).length} chunks (top ${(r.topScore || 0).toFixed(2)})`
            : 'no confident context';
          result.backend = r.backend || result.backend;
          break;
        }
        case 'data.query': {
          const cfg = current.config || {};
          const r = await deps.queryLive(bot, state.question);
          state.liveCount = r.count || 0;
          state.liveText = r.text || '';
          if (r.source) state.sources = [{ title: r.source, url: null }, ...state.sources];
          step.detail = r.count ? `${r.count} rows from ${r.source || 'live data'}` : 'no live rows';
          if (r.error) step.detail += ' — ' + r.error;
          break;
        }
        case 'db.sql': {
          const cfg = current.config || {};
          const r = await deps.sqlQuery(bot, cfg.connectionId, String(cfg.question || '').trim() || state.question);
          state.liveCount = r.count || 0;
          state.liveText = r.text || '';
          state.lastSql = r.sql || null;
          step.detail = r.error ? 'error: ' + r.error : (r.count ? `${r.count} rows via SQL` : 'no rows');
          break;
        }
        case 'llm.answer': {
          const cfg = current.config || {};
          const persona = String(cfg.persona || '').trim() || bot.persona || '';
          const useTools = truthy(cfg.useTools);
          const maxToolCalls = Number(cfg.maxToolCalls) || 3;
          const fallbackToVerbatim = truthy(cfg.fallbackToVerbatim);
          const topText = () => {
            const t0 = state.retrieved[0];
            return t0 ? ((t0.row && t0.row.text) || t0.text || '') : '';
          };
          let text = '';
          try {
            const r = await deps.llmAnswer(bot, state.question, state, {
              persona,
              useTools,
              maxToolCalls,
              onToken: (tok) => { if (onToken) onToken(tok); },
            });
            text = String(r.text || '').trim();
            result.backend = r.backend || result.backend;
            step.detail = `llm ${r.backend || ''} ${text.length} chars`;
          } catch (e) {
            step.ok = false;
            step.detail = 'llm failed: ' + String((e && e.message) || e).slice(0, 140);
            if (fallbackToVerbatim && topText()) {
              text = topText();
              result.note = 'The AI brain was unreachable, so I answered from stored knowledge.';
            } else if (topText()) {
              text = topText();
            } else {
              text = '';
            }
          }
          if (text) {
            state.reply = text;
            result.reply = text;
            result.layer = 'L3';
            if (onToken && !state.replyStreamed) onToken(text); // non-streaming deps: emit once
          }
          break;
        }
        case 'action.reply': {
          const cfg = current.config || {};
          const mode = String(cfg.mode || 'fixed');
          let text = '';
          if (mode === 'refusal') text = refusalText();
          else if (mode === 'storm' && state.storm) { text = state.storm.a; result.layer = 'L1'; }
          else if (mode === 'live') text = state.liveText;
          else text = String(cfg.text || '');
          if (text) { state.reply = text; result.reply = text; if (!result.layer) result.layer = mode === 'refusal' ? 'refusal' : (result.layer || 'L2'); }
          step.detail = `reply(${mode}) ${text.length} chars`;
          break;
        }
        case 'action.handoff': {
          const cfg = current.config || {};
          const text = String(cfg.message || '').trim() || handoffText();
          state.reply = text;
          result.reply = text;
          result.layer = 'L4';
          step.detail = 'handoff offered';
          break;
        }
        case 'action.webhook': {
          const cfg = current.config || {};
          const body = String(cfg.bodyJson || '')
            .replace(/\{question\}/g, state.question)
            .replace(/\{reply\}/g, state.reply || '')
            .replace(/\{sessionId\}/g, state.sessionId);
          let bodyObj = null;
          try { bodyObj = body ? JSON.parse(body) : { event: 'conversation', question: state.question, reply: state.reply, sessionId: state.sessionId }; }
          catch { bodyObj = { question: state.question, reply: state.reply, sessionId: state.sessionId }; }
          const r = await deps.webhook(cfg.url, bodyObj);
          step.ok = !!r.ok;
          step.detail = r.ok ? 'webhook sent' : 'webhook failed: ' + String(r.error || '').slice(0, 100);
          break;
        }
        case 'action.email': {
          const cfg = current.config || {};
          const subject = String(cfg.subject || '').replace(/\{question\}/g, state.question).slice(0, 200) || 'SNAP conversation';
          const r = await deps.email(cfg.to, subject, `Question: ${state.question}\n\nReply: ${state.reply || ''}\n\nSession: ${state.sessionId}\nChannel: ${state.channel}`);
          step.ok = !!r.ok;
          step.detail = r.ok ? 'email sent' : 'email failed: ' + String(r.error || '').slice(0, 100);
          break;
        }
        default:
          step.ok = false;
          step.detail = 'unknown node type';
      }
    } catch (e) {
      step.ok = false;
      step.detail = String((e && e.message) || e).slice(0, 200);
    }
    step.ms = Date.now() - t0;
    trace.push(step);

    // Terminal reply nodes end the flow even if an edge exists.
    const isTerminal = current.type === 'action.reply' || current.type === 'action.handoff'
      || (current.type === 'llm.answer' && result.reply);
    if (isTerminal) {
      if (result.layer === 'L1' && state.storm) result.reply = state.storm.a;
      return finish(result.layer || 'L2', result.layer === 'L4', result.note);
    }

    const outs = edgeFrom(flow, current.id, nextPort);
    if (!outs.length) {
      return finish(result.layer || (result.reply ? 'L2' : 'L4'), !result.reply, result.note);
    }
    current = nodesById.get(String(outs[0].to).split(':')[0]);
  }

  if (steps >= MAX_STEPS) {
    trace.push({ node: '(limit)', type: '(limit)', label: 'Step limit', ok: false, detail: 'Flow exceeded ' + MAX_STEPS + ' steps (loop?)', ms: 0 });
  }
  return finish(result.layer || (result.reply ? 'L2' : 'L4'), !result.reply, result.note);
}
