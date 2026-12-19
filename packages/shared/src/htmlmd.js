// SNAP v2 — HTML → text/markdown-lite + sitemap helpers for the crawler.
// Cloudflare's toMarkdown service handles PDFs/HTML server-side; this module
// is the local fallback for HTML (no AI cost) and the sitemap/robots plumbing.

import { fetchWithTimeout } from './util.js';

export function stripHtml(html) {
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
       .replace(/<style[\s\S]*?<\/style>/gi, ' ')
       .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
       .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|table)>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
       .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
       .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
  return s.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export function extractTitle(html, fallback) {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripHtml(m[1]).slice(0, 200) : fallback;
}

// Markdown-lite headings for the local HTML conversion: h1-h6 become # lines,
// so the structure-aware chunker can split on them.
export function htmlToMarkdown(html) {
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
       .replace(/<style[\s\S]*?<\/style>/gi, ' ')
       .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
       .replace(/<!--[\s\S]*?-->/g, ' ');
  for (let i = 1; i <= 6; i++) {
    s = s.replace(new RegExp(`<h${i}[^>]*>([\\s\\S]*?)</h${i}>`, 'gi'), (m, inner) => {
      const text = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return '\n' + '#'.repeat(i) + ' ' + text + '\n';
    });
  }
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, inner) => '\n- ' + inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  s = s.replace(/<\/(p|div|li|tr|section|article|blockquote|table|h[1-6])>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
       .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
       .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
  return s.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractLinks(html, base) {
  const out = [];
  try {
    const b = new URL(base);
    const re = /<a[^>]+href=["']([^"'#]+)["']/gi;
    let m;
    while ((m = re.exec(html)) && out.length < 50) {
      try {
        const u = new URL(m[1], b);
        if (u.host === b.host && /^https?:$/.test(u.protocol)
          && !/\.(png|jpe?g|gif|svg|webp|zip|css|js|ico)$/i.test(u.pathname)) {
          out.push(u.href.split('#')[0]);
        }
      } catch { /* skip malformed href */ }
    }
  } catch { /* invalid base URL */ }
  return [...new Set(out)];
}

export async function crawlPage(url) {
  const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'SNAP-chatbot/2.0 (+knowledge-ingest)' } }, 20000);
  if (!r.ok) throw new Error(`Fetch failed with HTTP ${r.status} for ${url}`);
  const ct = r.headers.get('Content-Type') || '';
  const raw = await r.text();
  if (ct.includes('html')) {
    return { url, title: extractTitle(raw, url), text: htmlToMarkdown(raw), links: extractLinks(raw, url) };
  }
  return { url, title: url.split('/').pop() || url, text: raw, links: [] };
}

// Parse a sitemap.xml (or sitemap index) → URL list. Bounded to maxPages.
export function parseSitemap(xml, maxPages = 500) {
  const urls = [];
  if (/<sitemapindex/i.test(xml)) {
    const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
    let m;
    while ((m = re.exec(xml)) && urls.length < 50) urls.push(m[1]); // nested sitemaps only
    return { kind: 'index', urls };
  }
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(xml)) && urls.length < maxPages) {
    const u = m[1];
    if (!/\.(png|jpe?g|gif|svg|webp|zip|css|js|ico|pdf)$/i.test(u)) urls.push(u);
  }
  return { kind: 'urlset', urls };
}

// robots.txt → sitemap URLs (the "Sitemap:" lines).
export function parseRobotsSitemaps(txt) {
  const out = [];
  const re = /^\s*sitemap:\s*(\S+)\s*$/gim;
  let m;
  while ((m = re.exec(txt))) out.push(m[1]);
  return out;
}

// Same-host guard for crawls.
export function sameHost(a, b) {
  try { return new URL(a).host === new URL(b).host; } catch { return false; }
}
