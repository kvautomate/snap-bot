// SNAP v2 — structure-aware chunker.
//
// Upgrades over v1: heading-aware splitting (markdown # headings and HTML
// section blocks become natural boundaries and are carried as chunk titles),
// tables/code-fence blocks are never split mid-block, and there is no 200-chunk
// document cap — extraction runs in background Workflows now, so a chunk cap
// only exists as a sanity ceiling (default 4000/doc).
//
// Pure functions — unit-tested.

export const CHUNK_MAX = 900;
export const CHUNK_OVERLAP = 120;
export const MAX_CHUNKS_PER_DOC = 4000;

// Clean a raw text (HTML stripped upstream) into normalized lines.
function normalizeLines(text) {
  return String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Detect heading lines: markdown ATX (#, ##, …), setext underlines and short
// Title Case / ALL CAPS standalone lines (common in PDFs and DOCX dumps).
export function isHeadingLine(line) {
  const l = String(line || '').trim();
  if (!l || l.length > 120) return 0;
  const md = l.match(/^(#{1,6})\s+(.*)$/);
  if (md) return md[1].length; // 1..6 = heading level
  if (/^={3,}$/.test(l) || /^-{3,}$/.test(l)) return 7; // decorative rule — treated as break
  // ALL CAPS or Title Case standalone line of >= 2 and <= 10 words with no
  // ending sentence punctuation → treat as a heading (level 3).
  const words = l.split(/\s+/);
  const noPunct = !/[.!?,;:]$/.test(l);
  const isCaps = words.length >= 2 && words.length <= 10 && l === l.toUpperCase() && /[A-Z]/.test(l) && /[A-Z]{2,}/.test(l.replace(/[^A-Za-z]/g, ''));
  const isTitle = words.length >= 2 && words.length <= 10 && noPunct
    && words.every((w) => /^[A-Z0-9]/.test(w));
  if (isCaps) return 3;
  if (isTitle && words.length <= 8) return 4;
  return 0;
}

// Markdown table / code fence / list block detection: these must not be split.
function isBlockStart(line, prevLines) {
  const l = line.trim();
  if (/^\|.*\|/.test(l) && line.split('|').length >= 3) return 'table';
  if (/^(```|~~~)/.test(l)) return 'fence';
  return null;
}

// Split raw text into sections: [{ title, body }] where title is the nearest
// preceding heading (or ''). Blocks (tables/fences) stay atomic inside a body.
export function splitSections(text) {
  const lines = normalizeLines(text);
  const sections = [];
  let cur = { title: '', body: [] };
  let block = null; // null | 'table' | 'fence'

  const flush = () => {
    const body = cur.body.join('\n').trim();
    if (body) sections.push({ title: cur.title, body });
    cur.body = [];
  };

  for (const line of lines) {
    if (block === 'fence') {
      cur.body.push(line);
      if (/^(```|~~~)\s*$/.test(line.trim()) ) block = null;
      continue;
    }
    const bs = block ? block : isBlockStart(line, cur.body);
    if (bs === 'fence') { block = 'fence'; cur.body.push(line); continue; }
    if (bs === 'table') {
      if (block === 'table') { cur.body.push(line); continue; }
      flush();
      block = 'table';
      cur.body.push(line);
      continue;
    }
    if (block === 'table') {
      // table ends at the first non-| line
      flush();
      block = null;
    }
    const h = isHeadingLine(line);
    if (h === 7) { // decorative rule — boundary
      flush();
      continue;
    }
    if (h && h <= 6) {
      flush();
      cur.title = line.replace(/^#{1,6}\s*/, '').trim().slice(0, 200);
      continue;
    }
    cur.body.push(line);
  }
  if (block === 'table') flush();
  flush();
  return sections.length ? sections : [{ title: '', body: String(text || '').trim() }].filter((s) => s.body);
}

// Sentence-aware packing of one body with overlap (ported from v1, unchanged
// behavior but reusable).
function packBody(body, maxLen = CHUNK_MAX, overlap = CHUNK_OVERLAP) {
  const paras = String(body).split(/\n{2,}/).map((p) => p.replace(/[ \t]+/g, ' ').trim()).filter((p) => p.length > 0);
  const splitLong = (p) => {
    const out = [];
    const sentences = p.match(/[^.!?。！？]+[.!?。！？]*/g) || [p];
    let cur = '';
    for (const sent of sentences) {
      if (sent.length > maxLen) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        for (let i = 0; i < sent.length; i += maxLen) out.push(sent.slice(i, i + maxLen));
        continue;
      }
      if ((cur + ' ' + sent).trim().length > maxLen) {
        out.push(cur.trim());
        cur = cur.slice(Math.max(0, cur.length - overlap)) + ' ' + sent;
      } else {
        cur = cur ? cur + ' ' + sent : sent;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  const pieces = [];
  let cur = '';
  for (const p of paras) {
    const parts = p.length > maxLen ? splitLong(p) : [p];
    for (const part of parts) {
      if (cur && cur.length + part.length + 1 > maxLen) {
        pieces.push(cur);
        cur = part;
      } else {
        cur = cur ? cur + '\n' + part : part;
      }
    }
  }
  if (cur.trim()) pieces.push(cur);
  return pieces;
}

// Main entry: text → [{ title, text }] chunks. maxPieces=null means no cap.
export function chunkText(text, { maxLen = CHUNK_MAX, maxPieces = MAX_CHUNKS_PER_DOC } = {}) {
  const sections = splitSections(text);
  const out = [];
  for (const sec of sections) {
    const pieces = packBody(sec.body, maxLen);
    for (const p of pieces) {
      out.push({ title: sec.title || null, text: p });
    }
  }
  return typeof maxPieces === 'number' ? out.slice(0, maxPieces) : out;
}

// Legacy v1 entry (plain chunking, no titles) kept for compatibility + tests.
export function chunkPlain(text, maxLen = CHUNK_MAX, maxPieces = null) {
  return packBody(text, maxLen).map((t) => ({ title: null, text: t }))
    .slice(0, maxPieces == null ? Infinity : maxPieces);
}
