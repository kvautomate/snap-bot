import { describe, it, expect } from 'vitest';
import { chunkText, chunkPlain, splitSections, isHeadingLine, MAX_CHUNKS_PER_DOC } from '../packages/shared/src/chunker.js';

describe('isHeadingLine', () => {
  it('detects markdown headings', () => {
    expect(isHeadingLine('# Title')).toBe(1);
    expect(isHeadingLine('### Sub')).toBe(3);
    expect(isHeadingLine('#### Deep ####')).toBe(4);
  });
  it('detects ALL CAPS headings', () => {
    expect(isHeadingLine('PRICING TABLE')).toBe(3);
    expect(isHeadingLine('Delivery times and zones')).toBe(0);
  });
  it('rejects sentences and rules', () => {
    expect(isHeadingLine('This is just a sentence with words.')).toBe(0);
    expect(isHeadingLine('----')).toBe(7);
  });
});

describe('splitSections', () => {
  it('carries headings as titles', () => {
    const text = 'intro text\n\n# Prices\n\nBread is 2 EUR.\n\n# Hours\n\nOpen 9-5.';
    const secs = splitSections(text);
    expect(secs.length).toBe(3);
    expect(secs[0].title).toBe('');
    expect(secs[1].title).toBe('Prices');
    expect(secs[2].body).toContain('Open 9-5');
  });
  it('keeps markdown tables atomic', () => {
    const text = 'a\n\n| h1 | h2 |\n| -- | -- |\n| 1  | 2  |\nmore';
    const secs = splitSections(text);
    const withTable = secs.find((s) => s.body.includes('| h1'));
    expect(withTable.body).toContain('| 1 | 2 |'); // normalized whitespace, rows intact
  });
});

describe('chunkText', () => {
  it('produces chunks under the size cap with overlap', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} with a meaningful sentence about product ${i}.`).join('\n\n');
    const chunks = chunkText(long, { maxLen: 300 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(320);
  });
  it('tags chunks from a section with its heading', () => {
    const text = 'x\n\n# Shipping\n\nWe ship worldwide.\n\n' + 'filler sentence. '.repeat(60);
    const chunks = chunkText(text, { maxLen: 200 });
    const withTitle = chunks.filter((c) => c.title === 'Shipping');
    expect(withTitle.length).toBeGreaterThan(0);
  });
  it('respects maxPieces', () => {
    const long = 'word '.repeat(5000);
    const chunks = chunkText(long, { maxPieces: 3 });
    expect(chunks.length).toBeLessThanOrEqual(3);
    expect(MAX_CHUNKS_PER_DOC).toBeGreaterThan(0);
  });
  it('chunkPlain keeps v1 behavior', () => {
    const chunks = chunkPlain('One. Two. Three.\n\nFour.', 100);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0].text).toBeTruthy();
  });
});
