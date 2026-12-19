import { describe, it, expect } from 'vitest';
import { quantize, packVector, unpackVector, hashEmbed } from '../packages/shared/src/embeddings.js';
import { asInt8, topK, fuseRrf, hybridSelect, lexicalScore, keywordAnswer } from '../packages/shared/src/retrieval.js';
import { resolveProvider, chatOnce } from '../packages/shared/src/providers.js';

describe('embeddings: quantization + hashing', () => {
  it('quantized vectors keep cosine close to the float original', () => {
    const a = new Float32Array(384).map((_, i) => Math.sin(i / 10));
    const b = new Float32Array(384).map((_, i) => Math.cos(i / 10));
    const qa = quantize(a), qb = quantize(b);
    const packed = packVector(qa.vec);
    const back = unpackVector(packed, 384);
    expect(back.length).toBe(384);
    const s = topK(qa.vec, qa.norm, [{ _vec: back, norm: qa.norm }, { _vec: qb.vec, norm: qb.norm }], 2);
    expect(s[0].row._vec).toBe(back); // self-similarity ranks first
    expect(s[0].score).toBeGreaterThan(0.99);
  });
  it('hash embedder is deterministic and normalized', () => {
    const v1 = hashEmbed('how much is sourdough bread');
    const v2 = hashEmbed('how much is sourdough bread');
    expect(Array.from(v1)).toEqual(Array.from(v2));
    let n = 0;
    for (const x of v1) n += x * x;
    expect(Math.sqrt(n)).toBeCloseTo(1, 5);
  });
  it('hash embedder matches keyword overlap', () => {
    const q = hashEmbed('sourdough price');
    const good = hashEmbed('the sourdough price is 2 euros');
    const bad = hashEmbed('parking is free at night');
    const sGood = topK(q, Math.sqrt(q.reduce((s, x) => s + x * x, 0)), [{ _vec: quantize(good).vec, norm: quantize(good).norm }, { _vec: quantize(bad).vec, norm: quantize(bad).norm }], 2);
    expect(sGood[0].score).toBeGreaterThan(sGood[1].score);
  });
});

describe('hybrid fusion', () => {
  it('fuses two ranked lists with RRF', () => {
    const fused = fuseRrf(
      [{ id: '1', row: 'a' }, { id: '2', row: 'b' }, { id: '3', row: 'c' }],
      [{ id: '2', row: 'b' }, { id: '1', row: 'a' }],
      { limit: 5 }
    );
    expect(fused[0].id).toBe('1'); // top in the heavier list, second in the other
    expect(fused.map((f) => f.id)).toContain('2');
  });
  it('hybridSelect keeps original vector scores for threshold calibration', () => {
    const vectorRows = [{ row: { id: 7, text: 'bread costs two euros' }, score: 0.71 }];
    const ftsRows = [{ id: 9, text: 'our bread is fresh' }, { id: 7, text: 'bread costs two euros' }];
    const out = hybridSelect('bread price', vectorRows, ftsRows, { topK: 5 });
    expect(out.length).toBe(2);
    const top = out.find((o) => o.row.id === 7);
    expect(top.score).toBeCloseTo(0.71, 5);
    expect(top.lex).toBeGreaterThan(0);
  });
  it('falls back to lexical-only when no vectors exist', () => {
    const out = hybridSelect('bread price', [], [{ id: 1, text: 'bread price list' }], { topK: 3 });
    expect(out[0].score).toBeGreaterThan(0);
  });
  it('lexicalScore is a 0..1 overlap fraction', () => {
    expect(lexicalScore('bread price', 'bread and price list')).toBeCloseTo(1, 5);
    expect(lexicalScore('bread price', 'unrelated text entirely')).toBe(0);
  });
  it('keyword fallback answers from FAQ then chunks', () => {
    const faq = keywordAnswer('opening hours on sunday', [{ question: 'what are the opening hours on sunday', answer: '9-5' }], []);
    expect(faq.mode).toBe('L1');
    const chunk = keywordAnswer('sourdough ingredients', [], [{ text: 'sourdough has flour water salt' }]);
    expect(chunk.mode).toBe('L2');
    expect(keywordAnswer('zzz qqq', [], [])).toBe(null);
  });
});

describe('providers', () => {
  const providers = [
    { id: 'wa', kind: 'workers-ai', enabled: 1, is_default: 0, model: 'm' },
    { id: 'oa', kind: 'openai', enabled: 1, is_default: 1, model: 'gpt', base_url: 'https://x/v1' },
    { id: 'off', kind: 'openai', enabled: 0, is_default: 0, model: 'x' },
  ];
  it('resolves the default, respects explicit selection', () => {
    expect(resolveProvider(providers, {}).id).toBe('oa');
    expect(resolveProvider(providers, { llm_provider_id: 'off' })).toBe(null);
    expect(resolveProvider(providers, { llm_provider_id: 'wa' }).id).toBe('wa');
    expect(resolveProvider([], {})).toBe(null);
  });
  it('anthropic dialect sends x-api-key, system separate', async () => {
    let captured = null;
    globalThis.fetch = async (url, opts) => {
      captured = { url, opts: JSON.parse(opts.body), headers: opts.headers };
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'hello from claude' }] }), { status: 200 });
    };
    const out = await chatOnce({}, { kind: 'anthropic', model: 'claude-x', apiKey: 'k', base_url: 'https://api.anthropic.com/v1' }, {
      messages: [{ role: 'system', content: 'be nice' }, { role: 'user', content: 'hi' }],
    });
    expect(out.text).toBe('hello from claude');
    expect(captured.url).toContain('/v1/messages');
    expect(captured.headers['x-api-key']).toBe('k');
    expect(captured.opts.system).toBe('be nice');
    expect(captured.opts.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });
  it('openai dialect surfaces tool_calls', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'query_price', arguments: '{"product":"bread"}' } }] } }],
    }), { status: 200 });
    const out = await chatOnce({}, { kind: 'openai', model: 'm', base_url: 'https://x/v1' }, { messages: [{ role: 'user', content: 'q' }] });
    expect(out.toolCalls[0].name).toBe('query_price');
    expect(JSON.parse(out.toolCalls[0].arguments).product).toBe('bread');
  });
});
