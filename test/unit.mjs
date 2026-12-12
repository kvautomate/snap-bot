// SNAP — unit tests for the pure-JS core (runs in plain Node, no Workers needed).
//   npm run test:unit

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { hashEmbed, quantize, packVector, unpackVector, HASH_DIMS, embedTexts } from '../src/embeddings.js';
import { chunkText, stripHtml, extractTitle, backendCompatError, chunkCapError, CHUNKS_PER_BOT_CAP } from '../src/ingest.js';
import { parseCsv } from '../src/connectors.js';
import { topK, asInt8, keywordAnswer } from '../src/retrieval.js';
import { fillTemplate, parseJson, escapeHtml, csvBody, csvCell, fnv1a32, contentTokens, searchTerms } from '../src/util.js';

let passed = 0;
let failed = 0;
const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

test('fnv1a32 is deterministic and stable', () => {
  assert.equal(fnv1a32('hello'), fnv1a32('hello'));
  assert.notEqual(fnv1a32('hello'), fnv1a32('world'));
});

test('hashEmbed is deterministic', () => {
  const a = hashEmbed('Our bakery opens at 8 AM every day');
  const b = hashEmbed('Our bakery opens at 8 AM every day');
  assert.deepEqual(Array.from(a), Array.from(b));
});

test('hashEmbed output dims and normalization', () => {
  const v = hashEmbed('The quick brown fox sells sourdough bread');
  assert.equal(v.length, HASH_DIMS);
  let n = 0;
  for (const x of v) n += x * x;
  assert.ok(Math.abs(Math.sqrt(n) - 1) < 1e-6, 'unit norm, got ' + Math.sqrt(n));
});

test('quantize keeps int8 range and packs/unpacks losslessly', () => {
  const f = hashEmbed('sourdough bread price list');
  const { vec, norm } = quantize(f);
  for (const x of vec) assert.ok(x >= -127 && x <= 127);
  assert.ok(norm > 100 && norm <= 128, 'norm ≈ 127, got ' + norm);
  const b64 = packVector(vec);
  const back = unpackVector(b64, HASH_DIMS);
  assert.deepEqual(Array.from(back), Array.from(vec));
});

test('asInt8 round-trips and enforces dims', () => {
  const { vec } = quantize(hashEmbed('round trip check'));
  const b64 = packVector(vec);
  assert.deepEqual(Array.from(asInt8(b64, HASH_DIMS)), Array.from(vec));
  assert.throws(() => asInt8(b64, 999), /Dimension mismatch/);
});

test('topK: query matches the right chunk', () => {
  const texts = [
    'Our bakery opens at 8 AM every day and closes at 6 PM.',
    'We sell used cars in Texas at low prices.',
    'Sourdough bread costs 5 dollars and rye bread 4 dollars.',
  ];
  const rows = texts.map((t, i) => {
    const q = quantize(hashEmbed(t));
    return { id: i, text: t, _vec: q.vec, norm: q.norm };
  });
  const qv = quantize(hashEmbed('what time do you open'));
  const tops = topK(qv.vec, qv.norm, rows, 3);
  assert.equal(tops[0].row.id, 0, 'expected opening-hours chunk first, got id ' + tops[0].row.id + ' (score ' + tops[0].score + ')');
  assert.ok(tops[0].score > tops[1].score);
});

test('chunkText: bounded chunk sizes, real content', () => {
  const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: ` + 'Our bakery has fresh bread every morning. '.repeat(20)).join('\n\n');
  const chunks = chunkText(long);
  assert.ok(chunks.length > 5, 'many chunks, got ' + chunks.length);
  for (const c of chunks) assert.ok(c.length <= 1100, 'chunk too large: ' + c.length);
  assert.ok(chunks[0].includes('Paragraph 0'));
});

test('chunkText: tiny text still produces one chunk', () => {
  const chunks = chunkText('Short but useful FAQ answer text that exceeds the 20 char threshold easily.');
  assert.equal(chunks.length, 1);
});

test('stripHtml removes scripts, styles and tags', () => {
  const html = '<html><head><title>My Shop</title><style>body{}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>Fresh bread &amp; cakes</p><a href="#">x</a></body></html>';
  const text = stripHtml(html);
  assert.ok(!text.includes('<'));
  assert.ok(!text.includes('alert'));
  assert.ok(text.includes('Hello'));
  assert.ok(text.includes('Fresh bread & cakes'));
  assert.equal(extractTitle(html, 'x'), 'My Shop');
});

test('parseCsv handles quotes, commas, newlines', () => {
  const rows = parseCsv('name,price\n"Sourdough, large",5.00\n"Rye\nspecial",4\nplain,1');
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], ['name', 'price']);
  assert.deepEqual(rows[1], ['Sourdough, large', '5.00']);
  assert.deepEqual(rows[2], ['Rye\nspecial', '4']);
  assert.deepEqual(rows[3], ['plain', '1']);
});

test('stemming makes "opens" match "open"', () => {
  const a = hashEmbed('bakery opens every day');
  const b = hashEmbed('bakery open every day');
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  assert.ok(dot > 0.9, 'cosine after stemming should be ~1, got ' + dot);
});

test('fillTemplate replaces placeholders', () => {
  assert.equal(fillTemplate('{key} costs {value}. Link: {url}', { key: 'Bread', value: '$5', url: 'https://x.y' }), 'Bread costs $5. Link: https://x.y');
  assert.equal(fillTemplate('{missing}', {}), '');
});

test('parseJson is safe', () => {
  assert.deepEqual(parseJson('{"a":1}', []), { a: 1 });
  assert.deepEqual(parseJson('not json', []), []);
  assert.deepEqual(parseJson('', []), []);
  assert.deepEqual(parseJson('null', []), []);
});

test('escapeHtml neutralizes injection', () => {
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
});

test('csvBody quotes and guards formula injection', () => {
  const csv = csvBody(['a', 'b'], [['=cmd()', 'has "quote"']]);
  assert.ok(csv.startsWith('a,b'));
  assert.ok(csv.includes("'=cmd()"));
  assert.ok(csv.includes('""quote""'));
  // Leading "-" is an OWASP DDE vector unless the cell is a plain number.
  assert.ok(csvCell('-2+3+cmd|\' /C calc\'!A0').startsWith("'-"));
  assert.equal(csvCell('-3.50'), '-3.50');
});

// --- B3: live-data search terms ---

test('contentTokens strips stopwords and short fragments', () => {
  assert.deepEqual(contentTokens('How much is the sourdough bread?'), ['sourdough', 'bread']);
  assert.deepEqual(contentTokens('Do you sell rye bread, and at what price?'), ['sell', 'rye', 'bread', 'price']);
  assert.deepEqual(contentTokens('a an the of'), []);
});

test('searchTerms strips the matched intent keyword (B3)', () => {
  assert.deepEqual(searchTerms('how much is the price of sourdough bread', ['price']), ['sourdough', 'bread']);
  assert.deepEqual(searchTerms('what is the stock status of the croissant?', ['stock', 'status']), ['croissant']);
  // Falls back to the raw tokens when keyword-stripping leaves nothing.
  assert.deepEqual(searchTerms('sourdough bread', ['sourdough', 'bread']), ['sourdough', 'bread']);
  assert.deepEqual(searchTerms('', []), []);
});

test('keyword that IS a product name leaves only filler tokens → retry differs (B3 retry)', () => {
  const q = 'do you have croissants in stock?';
  const stripped = searchTerms(q, ['croissant']); // "croissant" occurs inside "croissants"
  assert.deepEqual(stripped, ['stock']);
  const raw = contentTokens(q);
  assert.deepEqual(raw, ['croissants', 'stock']);
  // This inequality is exactly the condition connectorQuery uses to retry once.
  assert.notEqual(stripped.join(' '), raw.join(' '));
  // With a non-overlapping keyword the stripped set already equals the raw set.
  assert.equal(
    searchTerms('how much is the price of sourdough bread', ['price']).join(' '),
    contentTokens('how much is the sourdough bread').join(' ')
  );
});

// --- A1: embedding-store compatibility guard ---

test('backendCompatError allows matching/empty stores and rejects mismatches (A1)', () => {
  assert.equal(backendCompatError(null, { backend: 'hash', dims: 512 }), null);
  assert.equal(backendCompatError(768, { backend: 'workers-ai', dims: 768 }), null);
  assert.match(
    backendCompatError(768, { backend: 'hash', dims: 512 }),
    /fell back to the offline hashing embedder/
  );
  assert.match(
    backendCompatError(768, { backend: 'openai:x', dims: 1536 }),
    /Reindex this bot/
  );
  // A hash store (local dev) accepts a hash reindex.
  assert.equal(backendCompatError(512, { backend: 'hash', dims: 512 }), null);
});

// --- E10: per-bot chunk cap ---

test('chunkCapError enforces the per-bot ceiling (E10)', () => {
  assert.equal(chunkCapError(0, 50), null);
  assert.equal(chunkCapError(CHUNKS_PER_BOT_CAP, 0), null);
  assert.match(chunkCapError(CHUNKS_PER_BOT_CAP - 10, 20), /Chunk limit reached/);
  assert.match(chunkCapError(0, CHUNKS_PER_BOT_CAP + 1), /Chunk limit reached/);
});

// --- A2: keyword fallback while the embedding backend is unavailable ---

test('keywordAnswer matches chunks on one token and storm on two (A2)', () => {
  const chunks = [
    { text: 'Our bakery opens at 8 AM every day and closes at 6 PM.', title: 'Hours', url: 'https://x/h' },
    { text: 'We sell sourdough bread for 5 dollars. Fresh daily.', title: 'Bread', url: null },
  ];
  const storm = [
    { question: 'What time do you open?', answer: 'We open at 8 AM.' },
    { question: 'Do you deliver cakes?', answer: 'Yes, within the city.' },
  ];
  // Chunk hit: one distinctive token → L2 verbatim with sources.
  const r1 = keywordAnswer('do you sell croissants or sourdough?', storm, chunks);
  assert.equal(r1.mode, 'L2');
  assert.equal(r1.backend, 'keyword-fallback');
  assert.ok(r1.text.includes('sourdough'));
  assert.equal(r1.sources[0].title, 'Bread');
  // Storm hit: two token overlaps → precomputed L1 answer.
  const r2 = keywordAnswer('what time do you open on mondays?', storm, chunks);
  assert.equal(r2.mode, 'L1');
  assert.equal(r2.text, 'We open at 8 AM.');
  // Nothing matches → null (the caller keeps the "at capacity" handoff).
  assert.equal(keywordAnswer('who is the president of mars?', storm, chunks), null);
  assert.equal(keywordAnswer('hmm', storm, chunks), null); // only stopword-length tokens
});

// --- F15: per-bot Workers AI embedding model ---

test('embedTexts honors embedding_model for explicit Workers AI bots (F15)', async () => {
  const usedModels = [];
  const fakeAI = { run: async (model, opts) => { usedModels.push(model); return { data: opts.text.map(() => [0.1, 0.2, 0.3]) }; } };
  const r1 = await embedTexts({ AI: fakeAI }, { embedding_provider: 'workers-ai', embedding_model: '@cf/baai/bge-m3' }, ['x'], null);
  assert.equal(usedModels[0], '@cf/baai/bge-m3');
  assert.equal(r1.dims, 3);
  // 'auto' keeps the default model even when embedding_model is set (it may
  // belong to an OpenAI-compatible provider instead).
  const r2 = await embedTexts({ AI: fakeAI }, { embedding_provider: 'auto', embedding_model: 'text-embedding-3-small' }, ['x'], null);
  assert.notEqual(usedModels[1], 'text-embedding-3-small');
  assert.equal(r2.backend, 'workers-ai');
});

// --- F14: provider seed only on an empty table ---

test('schema.sql seeds the workers-ai provider only when the table is empty (F14)', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf-8');
  assert.ok(schema.includes('SELECT 1 FROM providers'), 'seed guarded with NOT EXISTS');
  assert.ok(!/INSERT OR IGNORE INTO providers/.test(schema), 'no re-seeding INSERT OR IGNORE');
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('PASS: ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL: ' + name + ' — ' + (e && e.message || e));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
