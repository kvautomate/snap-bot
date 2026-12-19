import { describe, it, expect } from 'vitest';
import { validateFlow, cascadePresetFlow, evalCondition, NODE_TYPES, FLOW_VERSION } from '../packages/shared/src/flows.js';
import { executeFlow, handoffText, refusalText } from '../packages/shared/src/executor.js';

describe('evalCondition', () => {
  const state = { refusal: true, topScore: 0.82, liveCount: 3, tags: ['a', 'b'], name: 'bread' };
  it('handles comparisons', () => {
    expect(evalCondition('refusal == true', state)).toBe(true);
    expect(evalCondition('topScore >= 0.75', state)).toBe(true);
    expect(evalCondition('topScore < 0.5', state)).toBe(false);
    expect(evalCondition('liveCount > 0', state)).toBe(true);
    expect(evalCondition('name != cake', state)).toBe(true);
  });
  it('handles and/or/not', () => {
    expect(evalCondition('refusal == true and topScore > 0.5', state)).toBe(true);
    expect(evalCondition('refusal == false or liveCount > 2', state)).toBe(true);
    expect(evalCondition('not refusal', state)).toBe(false);
    expect(evalCondition('!refusal', state)).toBe(false);
  });
  it('handles string literals and in-lists', () => {
    expect(evalCondition("name == 'bread'", state)).toBe(true);
    expect(evalCondition('name in [cake, bread]', state)).toBe(true);
    expect(evalCondition('name in [cake, pie]', state)).toBe(false);
  });
  it('unknown paths are null (falsy)', () => {
    expect(evalCondition('nonexistent == true', state)).toBe(false);
    expect(evalCondition('nonexistent', state)).toBe(false);
  });
  it('throws on syntax errors', () => {
    expect(() => evalCondition('refusal ==', {})).toThrow();
    expect(() => evalCondition('(a == 1', {})).toThrow();
    expect(() => evalCondition('a @ 1', {})).toThrow();
  });
});

describe('validateFlow', () => {
  it('validates the Cascade preset cleanly', () => {
    const flow = cascadePresetFlow();
    expect(flow.version).toBe(FLOW_VERSION);
    const check = validateFlow(flow);
    expect(check.errors).toEqual([]);
    expect(check.ok).toBe(true);
  });
  it('catches unknown types, bad edges, missing triggers', () => {
    expect(validateFlow({ version: 2, nodes: [{ id: 'a', type: 'nope', config: {} }], edges: [] }).ok).toBe(false);
    expect(validateFlow({ version: 2, nodes: [], edges: [] }).ok).toBe(false);
    const f = cascadePresetFlow();
    f.edges.push({ id: 'bad', from: 'ghost:zzz', to: 'trigger' });
    const check = validateFlow(f);
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes('ghost'))).toBe(true);
  });
  it('requires required config fields', () => {
    const f = { version: 2, nodes: [
      { id: 't', type: 'trigger.channel', config: {} },
      { id: 'c', type: 'logic.condition', config: {} },
    ], edges: [{ id: 'e', from: 't', to: 'c' }] };
    const check = validateFlow(f);
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes('Expression'))).toBe(true);
  });
  it('every node type is registered with outputs', () => {
    for (const [type, spec] of Object.entries(NODE_TYPES)) {
      expect(spec.label).toBeTruthy();
      expect(Array.isArray(spec.outputs)).toBe(true);
    }
  });
});

describe('executeFlow — Cascade preset semantics', () => {
  const flow = cascadePresetFlow();
  const bot = {
    id: 'b1',
    persona: 'test persona',
    refuse_topics: ['politics'],
    live_intents: [{ keywords: ['price'], connection_id: 'c1', template: '' }],
    cascade: { stormThreshold: 0.88, retrievalThreshold: 0.75, llmEnabled: true },
  };

  const baseDeps = {
    matchStorm: async () => ({ match: false }),
    searchKnowledge: async () => ({ tops: [], hasContext: false, topScore: 0, sources: [], backend: 'hash' }),
    queryLive: async () => ({ count: 0, text: '' }),
    sqlQuery: async () => ({ count: 0, text: '' }),
    llmAnswer: async () => ({ text: 'LLM answer from context' }),
    webhook: async () => ({ ok: true }),
    email: async () => ({ ok: true }),
  };

  async function run(question, overrides = {}) {
    return executeFlow(flow, { ...baseDeps, ...overrides }, { bot, question, channel: 'web', sessionId: 's1', history: [] });
  }

  it('refuses refusal-list topics before anything else', async () => {
    const r = await run('tell me about politics');
    expect(r.layer).toBe('refusal');
    expect(r.reply).toBe(refusalText());
  });

  it('replies with live data when the intent fires', async () => {
    let called = false;
    const r = await run('what is the price of bread?', {
      queryLive: async () => { called = true; return { count: 2, text: 'bread: 2 EUR', source: 'Shopify' }; },
    });
    expect(called).toBe(true);
    expect(r.layer).toBe('L2');
    expect(r.reply).toBe('bread: 2 EUR');
    expect(r.sources[0].title).toBe('Shopify');
  });

  it('answers from the FAQ storm when matched', async () => {
    const r = await run('what are your opening hours?', {
      matchStorm: async () => ({ match: true, q: 'opening hours?', a: 'We are open 9 to 5.', score: 0.95 }),
    });
    expect(r.layer).toBe('L1');
    expect(r.reply).toBe('We are open 9 to 5.');
  });

  it('synthesizes with the LLM when context is confident', async () => {
    const r = await run('do you ship internationally?', {
      searchKnowledge: async () => ({
        tops: [{ row: { id: 1, text: 'We ship worldwide from Monday to Friday.', title: 'Shipping', url: 'https://x/sh' }, score: 0.9 }],
        hasContext: true, topScore: 0.9, sources: [{ title: 'Shipping', url: 'https://x/sh' }], backend: 'workers-ai',
      }),
    });
    expect(r.layer).toBe('L3');
    expect(r.reply).toBe('LLM answer from context');
    expect(r.sources[0].title).toBe('Shipping');
  });

  it('hands off with a lead offer when nothing matches', async () => {
    const r = await run('who won the 1998 world cup?');
    expect(r.layer).toBe('L4');
    expect(r.leadOffer).toBe(true);
    expect(r.reply).toBe(handoffText());
  });

  it('falls back to the top chunk verbatim when the LLM fails', async () => {
    const r = await run('how do I return an item?', {
      searchKnowledge: async () => ({
        tops: [{ row: { id: 1, text: 'Returns are accepted within 30 days.', title: 'Returns' }, score: 0.85 }],
        hasContext: true, topScore: 0.85, sources: [], backend: 'hash',
      }),
      llmAnswer: async () => { throw new Error('provider down'); },
    });
    expect(r.layer).toBe('L3');
    expect(r.reply).toBe('Returns are accepted within 30 days.');
    expect(r.note).toContain('stored knowledge');
  });

  it('stops runaway loops at the step limit', async () => {
    // build a loop: condition true → itself
    const loop = {
      version: 2,
      nodes: [
        { id: 't', type: 'trigger.channel', config: {} },
        { id: 'c1', type: 'logic.condition', config: { expr: 'true' } },
        { id: 'r', type: 'action.reply', config: { mode: 'fixed', text: 'never reached' } },
      ],
      edges: [
        { id: 'e1', from: 't', to: 'c1' },
        { id: 'e2', from: 'c1:true', to: 'c1' },
        { id: 'e3', from: 'c1:false', to: 'r' },
      ],
    };
    const r = await executeFlow(loop, baseDeps, { bot, question: 'hi', channel: 'web', sessionId: 's' });
    expect(r.trace.some((s) => s.node === '(limit)')).toBe(true);
  });

  it('handles a full custom flow: db.sql node then reply', async () => {
    const custom = {
      version: 2,
      nodes: [
        { id: 't', type: 'trigger.channel', config: {} },
        { id: 'sql', type: 'db.sql', config: { connectionId: 'conn1' } },
        { id: 'cond', type: 'logic.condition', config: { expr: 'liveCount > 0' } },
        { id: 'yes', type: 'action.reply', config: { mode: 'live', text: '' } },
        { id: 'no', type: 'action.handoff', config: {} },
      ],
      edges: [
        { id: 'e1', from: 't', to: 'sql' },
        { id: 'e2', from: 'sql', to: 'cond' },
        { id: 'e3', from: 'cond:true', to: 'yes' },
        { id: 'e4', from: 'cond:false', to: 'no' },
      ],
    };
    // mode=fixed with empty text → empty reply → finish() falls back to handoff
    const r1 = await executeFlow(custom, {
      ...baseDeps,
      sqlQuery: async () => ({ count: 1, text: 'name: bread | price: 2', sql: 'SELECT 1' }),
      llmAnswer: async () => ({ text: '' }),
    }, { bot, question: 'price of bread', channel: 'web', sessionId: 's', history: [] });
    expect(r1.reply).toContain('bread');
    const r2 = await executeFlow(custom, { ...baseDeps, sqlQuery: async () => ({ count: 0, text: '' }) },
      { bot, question: 'price of bread', channel: 'web', sessionId: 's', history: [] });
    expect(r2.layer).toBe('L4');
  });
});
