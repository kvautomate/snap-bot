// SNAP v2 — extraction dispatcher: turns an uploaded file into clean text.
//
// Tier 1 (per plan §4.2): Cloudflare Workers AI Markdown Conversion
// (env.AI.toMarkdown) — PDF and HTML conversion runs as a platform service,
// no Worker CPU and no Neurons for text extraction.
// Tier 2 (local, deterministic, zero cost): DOCX / XLSX / CSV / TSV / MD / TXT
// extraction in this module (fflate unzip + XML walk).
//
// Large PDFs are pre-split at upload time by page range when toMarkdown
// reports a size failure; see files.js. Returns { text, engine, error? }.

import { docxToText } from '../../shared/src/docx.js';
import { xlsxToText, csvToText } from '../../shared/src/xlsx.js';
import { htmlToMarkdown, stripHtml } from '../../shared/src/htmlmd.js';

export const SUPPORTED_MIME = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
  'text/tab-separated-values',
  'text/html',
  'text/plain',
  'text/markdown',
  'application/json',
];

// Guess the format from name + mime.
export function detectFormat(name, mime) {
  const n = String(name || '').toLowerCase();
  if (/\.(docx)$/.test(n)) return 'docx';
  if (/\.(xlsx|xlsm)$/.test(n)) return 'xlsx';
  if (/\.(xls)$/.test(n)) return 'xls';
  if (/\.(csv)$/.test(n) || mime === 'text/csv') return 'csv';
  if (/\.(tsv)$/.test(n) || mime === 'text/tab-separated-values') return 'tsv';
  if (/\.(html?|xhtml)$/.test(n) || mime === 'text/html') return 'html';
  if (/\.(md|markdown)$/.test(n) || mime === 'text/markdown') return 'md';
  if (/\.(json)$/.test(n) || mime === 'application/json') return 'json';
  if (/\.pdf$/.test(n) || mime === 'application/pdf') return 'pdf';
  return 'txt';
}

// Local extraction (tier 2). Returns { text, error? }.
export function extractLocal(format, bytes) {
  try {
    switch (format) {
      case 'docx': return { text: docxToText(bytes) };
      case 'xlsx': return { text: xlsxToText(bytes) };
      case 'xls': return { error: 'Legacy .xls is not supported — save as .xlsx or .csv.' };
      case 'csv': return { text: csvToText(new TextDecoder().decode(bytes)) };
      case 'tsv': return { text: csvToText(new TextDecoder().decode(bytes)) };
      case 'html': return { text: htmlToMarkdown(new TextDecoder().decode(bytes)) };
      case 'md':
      case 'txt':
      case 'json': return { text: new TextDecoder().decode(bytes) };
      default: return { text: new TextDecoder().decode(bytes) };
    }
  } catch (e) {
    return { text: '', error: String((e && e.message) || e).slice(0, 300) };
  }
}

// Tier 1: Workers AI toMarkdown (PDF / HTML). Returns { text, engine, error? }.
export async function extractToMarkdown(env, name, blob) {
  if (!env.AI || typeof env.AI.toMarkdown !== 'function') {
    return { text: '', engine: null, error: 'Workers AI toMarkdown is not available on this deployment.' };
  }
  try {
    const result = await env.AI.toMarkdown([{ name: String(name || 'file'), blob }]);
    const first = Array.isArray(result) ? result[0] : result;
    const text = first && first.result ? String(first.result) : '';
    if (!text.trim()) return { text: '', engine: 'toMarkdown', error: 'toMarkdown returned empty output.' };
    return { text, engine: 'toMarkdown' };
  } catch (e) {
    return { text: '', engine: null, error: String((e && e.message) || e).slice(0, 300) };
  }
}

// Main entry: (format, bytes, name, env) → { text, engine } or throws.
// Order: docx/xlsx/csv/tsv/md/txt/json local; pdf/html via toMarkdown with a
// local fallback (html only — pdf needs the service).
export async function extractFile(env, name, mime, bytes) {
  const format = detectFormat(name, mime);
  if (format === 'pdf' || format === 'html') {
    const md = await extractToMarkdown(env, name, new Blob([bytes]));
    if (md.text) return { text: md.text, engine: md.engine, format };
    if (format === 'html') {
      const local = extractLocal('html', bytes);
      if (local.text) return { text: local.text, engine: 'local-html', format };
    }
    return { text: '', engine: null, format, error: md.error || 'PDF extraction failed.' };
  }
  const local = extractLocal(format, bytes);
  if (local.error) return { text: '', engine: null, format, error: local.error };
  return { text: local.text, engine: 'local:' + format, format };
}
