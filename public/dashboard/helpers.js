// SNAP dashboard — shared helpers (no framework, plain ES modules).

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Fetch wrapper. Throws Error with .status; 401 redirects to the login view.
export async function api(path, opts = {}) {
  const r = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON (CSV export etc.) */ }
  if (r.status === 401) {
    const err = new Error('Not signed in');
    err.status = 401;
    throw err;
  }
  if (!r.ok || j.ok === false) {
    // Surface the server's detail (e.g. the full local-LLM explanation) in the
    // message itself so toasts show something actionable, not "Internal error.".
    const err = new Error((j.error || ('HTTP ' + r.status)) + (j.detail ? ' — ' + j.detail : ''));
    err.status = r.status;
    err.detail = j.detail || '';
    throw err;
  }
  return j;
}

export function toast(msg, kind) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const d = document.createElement('div');
  d.className = 'toast' + (kind === 'err' ? ' err' : '');
  d.textContent = msg;
  // G17: screen readers announce toasts.
  d.setAttribute('role', 'status');
  d.setAttribute('aria-live', 'polite');
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 4200);
}

export function chipHtml(ok, label, detail, latencyMs, warn) {
  const cls = warn ? 'warn' : ok ? 'ok' : 'bad';
  const latency = latencyMs != null ? ' · ' + latencyMs + 'ms' : '';
  return `<span class="chip ${cls}"><span class="dot"></span>${esc(label)}${latency}</span>`
    + (detail ? `<div class="kv">${esc(detail)}</div>` : '');
}

export function timeAgo(iso) {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'just now';
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + ' min ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' h ago';
  return Math.floor(h / 24) + ' d ago';
}

export function layerBadge(layer) {
  if (!layer) return '<span class="layerbadge">—</span>';
  return `<span class="layerbadge ${esc(layer)}">${esc(layer)}</span>`;
}

export function fmtDate(iso) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString(); } catch { return iso; }
}

export function trunc(s, n = 140) {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Copied to clipboard'); }
    catch { toast('Copy failed — select the text manually', 'err'); }
    ta.remove();
  }
}

export function botPicker(bots, currentId, hashPrefix) {
  if (!bots.length) {
    return `<div class="card"><div class="empty">No bots yet — create one on the <a href="#/bots">Bots</a> page first.</div></div>`;
  }
  const opts = bots.map((b) =>
    `<option value="${esc(b.id)}" ${b.id === currentId ? 'selected' : ''}>${esc(b.name)}</option>`
  ).join('');
  return `<div class="row wrap" style="margin-bottom:14px">
    <label style="margin:0">Bot</label>
    <select id="botpick" style="width:auto;min-width:200px">${opts}</select>
    <span class="right"></span>
  </div>`;
}

export function wireBotPicker(getEl, bots, hashPrefix) {
  const el = getEl('botpick');
  if (!el) return null;
  el.addEventListener('change', () => {
    location.hash = '#/' + hashPrefix + '/' + encodeURIComponent(el.value);
  });
  return el.value || (bots[0] && bots[0].id) || null;
}

export function btnBusy(btn, busy, busyLabel) {
  if (!btn) return;
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> ' + esc(busyLabel || 'Working…');
  } else {
    btn.disabled = false;
    btn.textContent = btn.dataset.label || btn.textContent;
  }
}
