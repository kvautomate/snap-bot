import { describe, it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { docxToText } from '../packages/shared/src/docx.js';
import { xlsxToText, csvToText } from '../packages/shared/src/xlsx.js';
import { stripHtml, htmlToMarkdown, parseSitemap, parseRobotsSitemaps, extractLinks } from '../packages/shared/src/htmlmd.js';

describe('docx extraction', () => {
  it('extracts paragraphs and tables from a real docx zip', () => {
    const docXml = `<?xml version="1.0"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Shipping Policy</w:t></w:r></w:p>
        <w:p><w:r><w:t>We ship in </w:t></w:r><w:r><w:t>2-3 days</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Zone</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cost</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>EU</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>9 EUR</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body>
    </w:document>`;
    const zip = zipSync({ 'word/document.xml': strToU8(docXml), '[Content_Types].xml': strToU8('<Types/>') });
    const text = docxToText(zip);
    expect(text).toContain('Shipping Policy');
    expect(text).toContain('2-3 days');
    expect(text).toContain('Zone');
    expect(text).toContain('9 EUR');
  });
  it('rejects non-docx files', () => {
    const zip = zipSync({ 'hello.txt': strToU8('nope') });
    expect(() => docxToText(zip)).toThrow(/document\.xml/);
  });
});

describe('xlsx extraction', () => {
  it('reads shared strings and inline cells', () => {
    const sharedXml = `<sst count="3" uniqueCount="3"><si><t>Product</t></si><si><t>Price</t></si><si><t>Sourdough</t></si></sst>`;
    const sheetXml = `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>4.5</v></c></row>
      <row r="3"><c r="A3" t="inlineStr"><is><t>Bagel</t></is></c><c r="B3"><v>2</v></c></row>
    </sheetData></worksheet>`;
    const zip = zipSync({
      'xl/sharedStrings.xml': strToU8(sharedXml),
      'xl/worksheets/sheet1.xml': strToU8(sheetXml),
    });
    const text = xlsxToText(zip);
    expect(text).toContain('Product | Price');
    expect(text).toContain('Sourdough | 4.5');
    expect(text).toContain('Bagel | 2');
  });
});

describe('csv extraction', () => {
  it('aligns rows and drops empties', () => {
    const text = csvToText('name,price\nbread,2\n\nbagel,3');
    expect(text).toBe('name | price\nbread | 2\nbagel | 3');
  });
  it('handles quoted commas', () => {
    const text = csvToText('name,note\n"cake, big",nice');
    expect(text).toContain('cake, big | nice');
  });
});

describe('html helpers', () => {
  it('strips scripts and tags', () => {
    const t = stripHtml('<p>hi<script>alert(1)</script></p><style>.x{}</style><b>bold</b>');
    expect(t).toContain('hi');
    expect(t).toContain('bold');
    expect(t).not.toContain('alert');
    expect(t).not.toContain('<');
  });
  it('converts headings to markdown', () => {
    const md = htmlToMarkdown('<h1>Title</h1><p>Body text</p><li>item one</li>');
    expect(md).toContain('# Title');
    expect(md).toContain('- item one');
  });
  it('extracts same-host links only', () => {
    const links = extractLinks('<a href="/a">a</a><a href="https://other.com/b">b</a><a href="#frag">f</a>', 'https://site.com/x');
    expect(links).toEqual(['https://site.com/a']);
  });
  it('parses sitemaps and robots', () => {
    const sm = parseSitemap('<urlset><url><loc>https://a.com/1</loc></url><url><loc>https://a.com/2.png</loc></url></urlset>');
    expect(sm.urls).toEqual(['https://a.com/1']);
    const idx = parseSitemap('<sitemapindex><loc>https://a.com/s1.xml</loc></sitemapindex>');
    expect(idx.kind).toBe('index');
    expect(parseRobotsSitemaps('User-agent: *\nSitemap: https://a.com/sm.xml')).toEqual(['https://a.com/sm.xml']);
  });
});
