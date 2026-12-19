// SNAP v2 — DOCX text extraction (fflate: unzip word/document.xml, walk
// paragraphs and tables). Runs inside a Workflow step; cheap CPU per section.
//
// Pure-ish: takes Uint8Array bytes, returns text. Unit-tested with a real
// minimal DOCX fixture built at test time.

import { unzipSync, strFromU8 } from 'fflate';

function textOfXml(xml) {
  // Blocks: paragraphs and table cells become newlines.
  let s = xml;
  // tabs and breaks
  s = s.replace(/<w:tab[^>]*\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n');
  // paragraph + row boundaries
  s = s.replace(/<\/w:p>/g, '\n').replace(/<\/w:tc>/g, '\t').replace(/<\/w:tr>/g, '\n');
  // Rebuilding line-by-line: walk the remaining tags, capture <w:t> content.
  let out = '';
  let inText = false;
  const re = /<(\/?)w:(t|p|tc|tr)(\s[^>]*)?>/g;
  let m;
  while ((m = re.exec(s))) {
    const closing = m[1] === '/';
    const tag = m[2];
    if (tag === 'p' && closing) out += '\n';
    else if (tag === 'tr' && closing) out += '\n';
    else if (tag === 'tc' && closing) out += '\t';
    else if (tag === 't' && !closing) {
      // capture until </w:t>
      const closeIdx = s.indexOf('</w:t>', re.lastIndex);
      if (closeIdx < 0) break;
      out += s.slice(re.lastIndex, closeIdx);
      re.lastIndex = closeIdx + 6;
    }
  }
  return out;
}

// Convert a DOCX file (Uint8Array) to plain text with paragraph structure.
export function docxToText(bytes) {
  const files = unzipSync(new Uint8Array(bytes));
  const xmlName = Object.keys(files).find((n) => /^word\/document\.xml$/.test(n));
  if (!xmlName) throw new Error('Not a valid .docx file (word/document.xml missing)');
  const xml = strFromU8(files[xmlName]);
  let text = textOfXml(xml);
  // Unescape XML entities
  text = text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
  // Normalize: strip tabs at line ends, collapse spaces (but keep line breaks)
  text = text.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter((l) => l.length).join('\n');
  return text;
}
