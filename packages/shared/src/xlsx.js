// SNAP v2 — XLSX/CSV extraction. XLSX via fflate (sharedStrings.xml +
// sheet1.xml → grid text). CSV/tsv parse to aligned rows. Text extraction
// only: each non-empty row becomes a line of "cell | cell | cell" — good
// enough for knowledge retrieval (the chatbot needs facts, not formatting).

import { unzipSync, strFromU8 } from 'fflate';

function xmlEntities(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
}

// Parse a minimal subset: rows <row>, cells <c r="A1" t="s|str|inlineStr"><v>…</v>
export function parseSheetXml(xml, shared) {
  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let m;
  while ((m = rowRe.exec(xml))) {
    const cells = [];
    const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
    let c;
    while ((c = cellRe.exec(m[1]))) {
      const attrs = c[1];
      const inner = c[2];
      const refM = attrs.match(/r="([A-Z]+)(\d+)"/);
      const colIdx = refM ? colToIdx(refM[1]) : cells.length;
      const typeM = attrs.match(/t="([^"]+)"/);
      const type = typeM ? typeM[1] : 'n';
      let val = '';
      if (type === 's') {
        const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) val = shared[parseInt(vM[1], 10)] ?? '';
      } else if (type === 'inlineStr') {
        const texts = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]);
        val = texts.join('');
      } else {
        const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) val = vM[1];
      }
      cells[colIdx] = xmlEntities(String(val));
      // fill gaps with ''
      for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    }
    rows.push(cells);
  }
  return rows;
}

function colToIdx(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function xlsxToText(bytes) {
  const files = unzipSync(new Uint8Array(bytes));
  let shared = [];
  const ssName = Object.keys(files).find((n) => /^xl\/sharedStrings\.xml$/.test(n));
  if (ssName) {
    const xml = strFromU8(files[ssName]);
    shared = [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => {
      const texts = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]);
      return xmlEntities(texts.join(''));
    });
  }
  const sheetName = Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  if (!sheetName) throw new Error('Not a valid .xlsx file (no worksheet found)');
  const xml = strFromU8(files[sheetName]);
  const rows = parseSheetXml(xml, shared);
  const lines = rows
    .map((r) => r.map((c) => String(c).trim()).filter((c) => c !== '').join(' | '))
    .filter((l) => l.length);
  return lines.join('\n');
}

// CSV/TSV → aligned lines.
export function csvToText(raw) {
  const delim = (raw.split('\n')[0] || '').includes('\t') ? '\t' : ',';
  const rows = parseCsvGeneric(raw, delim);
  return rows
    .map((r) => r.map((c) => String(c).trim()).filter((c) => c !== '').join(' | '))
    .filter((l) => l.length)
    .join('\n');
}

function parseCsvGeneric(text, delim) {
  const rows = [];
  let cur = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { cur.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      cur.push(field); field = '';
      if (cur.length > 1 || cur[0] !== '') rows.push(cur);
      cur = [];
    } else field += c;
  }
  if (field !== '' || cur.length) { cur.push(field); if (cur.length > 1 || cur[0] !== '') rows.push(cur); }
  return rows;
}
