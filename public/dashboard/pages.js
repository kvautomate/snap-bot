// SNAP dashboard — Knowledge, Live Data, Inbox and Deploy pages.

import { esc, api, toast, chipHtml, timeAgo, copyText, layerBadge, fmtDate, trunc, botPicker, wireBotPicker, btnBusy } from './helpers.js';

async function loadBots() {
  return (await api('/api/admin/bots')).bots;
}

// ============================ KNOWLEDGE ============================

export async function renderKnowledge(main, botId) {
  const bots = await loadBots();
  main.innerHTML = `<h1>Knowledge</h1><p class="sub">Documents, pages and precomputed FAQ answers for one bot.</p>${botPicker(bots, botId, 'knowledge')}<div id="kb"></div>`;
  botId = wireBotPicker(() => document.getElementById('botpick'), bots, 'knowledge');
  if (!botId) return;
  const box = document.getElementById('kb');
  box.innerHTML = '<span class="spin dark"></span>';

  const [botRes, docsRes, stormRes] = await Promise.all([
    api('/api/admin/bots/' + encodeURIComponent(botId)),
    api('/api/admin/bots/' + encodeURIComponent(botId) + '/docs'),
    api('/api/admin/bots/' + encodeURIComponent(botId) + '/storm'),
  ]);
  const bot = botRes.bot;
  const docs = docsRes.docs;
  const storm = stormRes.storm;

  box.innerHTML = `
    <div class="card">
      <div class="row wrap">
        <h2 style="margin:0">Documents (${docs.length} · ${bots.find((x) => x.id === botId)?.chunk_count ?? 0} chunks)</h2>
        <span class="right"></span>
        <button class="btn ghost small" id="reindex">Reindex (re-embed)</button>
      </div>
      ${docs.length ? `<div class="tblwrap mt"><table>
        <tr><th>Name</th><th>Source</th><th>Chunks</th><th>Added</th><th></th></tr>
        ${docs.map((d) => `
          <tr>
            <td><b>${esc(d.name)}</b></td>
            <td><span class="layerbadge">${esc(d.source_type)}</span>${d.source_ref ? ` <a href="${esc(d.source_ref)}" target="_blank" rel="noopener">${esc(trunc(d.source_ref, 40))}</a>` : ''}</td>
            <td>${d.chunk_count}</td><td>${timeAgo(d.created_at)}</td>
            <td><button class="btn danger small" data-deldoc="${esc(d.id)}">Delete</button></td>
          </tr>`).join('')}
      </table></div>` : '<div class="empty mt">No documents yet — add one below.</div>'}
      <div class="tabs mt" role="tablist" aria-label="Document source">
        <button class="active" data-src="text" role="tab" aria-selected="true">Paste text</button>
        <button data-src="url" role="tab" aria-selected="false">Crawl URL</button>
      </div>
      <div id="src-text">
        <label>Document name</label><input id="ing-name" placeholder="e.g. FAQ page">
        <label>Text content</label><textarea id="ing-text" style="min-height:120px" placeholder="Paste FAQ, policies, product info…"></textarea>
      </div>
      <div id="src-url" style="display:none">
        <label>Page URL</label><input id="ing-url" placeholder="https://example.com/faq">
      </div>
      <div class="mt"><button class="btn" id="ing-go">Ingest document</button> <span class="kv" id="ing-note" aria-live="polite"></span></div>
    </div>

    <div class="card">
      <div class="row wrap"><h2 style="margin:0">Question Storm — precomputed FAQ answers (${storm.filter((s) => s.active).length} active)</h2></div>
      <div class="kv" style="margin-bottom:10px">Likely visitor questions answered at build time. At runtime they match instantly (layer L1) — free, fast and impossible to hallucinate. <b>Reindex re-embeds FAQ entries too</b>, so they keep matching after an embedding-backend change.</div>
      <div class="row wrap">
        <input id="storm-count" type="number" min="1" max="20" value="8" style="width:80px">
        <button class="btn ghost" id="storm-gen">Generate with LLM</button>
        <span class="kv">or add manually:</span>
      </div>
      <div class="mt">
        <input id="storm-q" placeholder="Question, e.g. Do you ship internationally?">
        <textarea id="storm-a" placeholder="Answer" style="margin-top:8px"></textarea>
        <div class="mt"><button class="btn small" id="storm-add">Add Q&amp;A</button></div>
      </div>
      ${storm.length ? `<div class="tblwrap mt"><table>
        <tr><th>Question</th><th>Answer</th><th>Origin</th><th>Active</th><th></th></tr>
        ${storm.map((s) => `
          <tr>
            <td>${esc(trunc(s.question, 80))}</td>
            <td>${esc(trunc(s.answer, 120))}</td>
            <td><span class="layerbadge">${esc(s.origin)}</span></td>
            <td>${s.active ? '✓' : '—'}</td>
            <td><div class="row">
              <button class="btn ghost small" data-tgl="${esc(s.id)}" data-to="${s.active ? '0' : '1'}">${s.active ? 'Disable' : 'Enable'}</button>
              <button class="btn danger small" data-delq="${esc(s.id)}">Delete</button>
            </div></td>
          </tr>`).join('')}
      </table></div>` : '<div class="empty mt">No FAQ entries yet.</div>'}
    </div>

    <div class="card">
      <h2>Try a question</h2>
      <div class="row">
        <input id="try-q" placeholder="Ask as a visitor would…">
        <button class="btn" id="try-go">Test</button>
      </div>
      <div id="try-out" class="mt"></div>
    </div>`;

  // ingest tabs
  box.querySelectorAll('[data-src]').forEach((t) => {
    t.addEventListener('click', () => {
      box.querySelectorAll('[data-src]').forEach((x) => {
        x.classList.remove('active');
        x.setAttribute('aria-selected', 'false');
      });
      t.classList.add('active');
      t.setAttribute('aria-selected', 'true');
      document.getElementById('src-text').style.display = t.dataset.src === 'text' ? '' : 'none';
      document.getElementById('src-url').style.display = t.dataset.src === 'url' ? '' : 'none';
    });
  });
  document.getElementById('ing-go').addEventListener('click', async (e) => {
    const isUrl = document.querySelector('[data-src].active').dataset.src === 'url';
    btnBusy(e.target, true, 'Ingesting…');
    try {
      const r = await api('/api/admin/bots/' + encodeURIComponent(botId) + '/ingest', {
        method: 'POST',
        body: isUrl
          ? { sourceType: 'url', url: document.getElementById('ing-url').value.trim(), name: document.getElementById('ing-name').value.trim() }
          : { sourceType: 'text', text: document.getElementById('ing-text').value, name: document.getElementById('ing-name').value.trim() },
      });
      document.getElementById('ing-note').textContent = `Added ${r.chunks} chunks via ${r.backend} (dims ${r.dims}).`
        + (r.truncated ? ' Document truncated at 200 chunks — split very large files into sections for full coverage.' : '');
      toast('Document ingested');
      renderKnowledge(main, botId);
    } catch (err) {
      toast(err.message, 'err');
      btnBusy(e.target, false);
    }
  });
  box.querySelectorAll('[data-deldoc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this document and its chunks?')) return;
      try { await api('/api/admin/docs/' + encodeURIComponent(btn.dataset.deldoc), { method: 'DELETE' }); renderKnowledge(main, botId); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  document.getElementById('reindex').addEventListener('click', async (e) => {
    btnBusy(e.target, true, 'Reindexing…');
    const note = document.getElementById('ing-note');
    try {
      let total = 0; let remaining = 1; let backend = ''; let after = null;
      while (remaining > 0) {
        const r = await api('/api/admin/bots/' + encodeURIComponent(botId) + '/reindex', { method: 'POST', body: { limit: 25, after } });
        remaining = r.remaining; backend = r.backend || backend; total += r.processed; after = r.nextAfter;
        note.textContent = `Re-embedding vectors (documents + FAQs)… ${r.total - remaining}/${r.total} via ${backend}`;
      }
      note.textContent = `Reindexed ${total} vectors (documents + FAQ entries) with ${backend || 'auto'}.`;
      toast('Reindex complete');
      btnBusy(e.target, false);
    } catch (err) {
      toast(err.message, 'err');
      btnBusy(e.target, false);
    }
  });
  // storm
  document.getElementById('storm-gen').addEventListener('click', async (e) => {
    btnBusy(e.target, true, 'Generating…');
    try {
      const r = await api('/api/admin/bots/' + encodeURIComponent(botId) + '/storm', {
        method: 'POST',
        body: { generate: true, count: Number(document.getElementById('storm-count').value) || 8 },
      });
      toast(`Generated ${r.created} Q&A pairs via ${r.backend} — review them below`);
      renderKnowledge(main, botId);
    } catch (err) {
      toast(err.message, 'err');
      btnBusy(e.target, false);
    }
  });
  document.getElementById('storm-add').addEventListener('click', async () => {
    try {
      await api('/api/admin/bots/' + encodeURIComponent(botId) + '/storm', {
        method: 'POST',
        body: { question: document.getElementById('storm-q').value, answer: document.getElementById('storm-a').value },
      });
      toast('Q&A added');
      renderKnowledge(main, botId);
    } catch (err) { toast(err.message, 'err'); }
  });
  box.querySelectorAll('[data-tgl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await api('/api/admin/storm/' + encodeURIComponent(btn.dataset.tgl), { method: 'PATCH', body: { active: btn.dataset.to === '1' } }); renderKnowledge(main, botId); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  box.querySelectorAll('[data-delq]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this FAQ entry?')) return;
      try { await api('/api/admin/storm/' + encodeURIComponent(btn.dataset.delq), { method: 'DELETE' }); renderKnowledge(main, botId); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  // try
  document.getElementById('try-go').addEventListener('click', async (e) => {
    const q = document.getElementById('try-q').value.trim();
    if (!q) return;
    btnBusy(e.target, true, 'Thinking…');
    const out = document.getElementById('try-out');
    try {
      const r = await api('/api/admin/bots/' + encodeURIComponent(botId) + '/try', { method: 'POST', body: { question: q } });
      const res = r.result;
      out.innerHTML = `
        <div class="row wrap">${layerBadge(res.layer)} <span class="kv">via ${esc(res.backend || '—')} · ${res.latencyMs}ms${res.note ? ' · ' + esc(res.note) : ''}</span></div>
        <div class="card tight mt" style="white-space:pre-wrap">${esc(res.text)}</div>
        ${(res.sources || []).length ? '<div class="row wrap">' + res.sources.map((s) => `<span class="chip idle">${esc(s.title || 'source')}${s.score != null ? ' · ' + s.score : ''}</span>`).join('') + '</div>' : ''}`;
    } catch (err) {
      out.innerHTML = `<div class="err">${esc(err.message)}</div>`;
    }
    btnBusy(e.target, false);
  });
}

// ============================ LIVE DATA ============================

export async function renderLive(main, botId) {
  const bots = await loadBots();
  main.innerHTML = `<h1>Live Data</h1><p class="sub">Connect the sources that keep changing — prices, stock, availability. Every connection has a Test button, n8n-style.</p>${botPicker(bots, botId, 'live')}<div id="lv"></div>`;
  botId = wireBotPicker(() => document.getElementById('botpick'), bots, 'live');
  if (!botId) return;
  const box = document.getElementById('lv');
  box.innerHTML = '<span class="spin dark"></span>';

  const res = await api('/api/admin/bots/' + encodeURIComponent(botId) + '/connectors');
  const connectors = res.connectors;
  const types = res.types;

  box.innerHTML = `
    <div class="card">
      <h2>Connections (${connectors.length})</h2>
      ${connectors.length ? connectors.map((c) => `
        <div class="card tight" style="margin-bottom:10px">
          <div class="row wrap">
            <b>${esc(c.label || c.type)}</b>
            <span class="chip idle">${esc(c.type)}</span>
            ${c.enabled ? '' : '<span class="chip warn"><span class="dot"></span>disabled</span>'}
            ${c.last_status === 'ok' ? `<span class="chip ok"><span class="dot"></span>connected · ${timeAgo(c.last_checked)}</span>`
              : c.last_status === 'fail' ? `<span class="chip bad"><span class="dot"></span>failed · ${timeAgo(c.last_checked)}</span>`
              : '<span class="chip idle"><span class="dot"></span>untested</span>'}
            <span class="right"></span>
            <button class="btn ghost small" data-ct="${esc(c.id)}">Test now</button>
            <button class="btn ghost small" data-cen="${esc(c.id)}" data-to="${c.enabled ? '0' : '1'}">${c.enabled ? 'Disable' : 'Enable'}</button>
            <button class="btn danger small" data-cdel="${esc(c.id)}">Delete</button>
          </div>
          ${c.last_error ? `<div class="kv" style="color:var(--bad)">${esc(c.last_error)}</div>` : ''}
          <div class="kv" id="cres-${esc(c.id)}"></div>
        </div>`).join('') : '<div class="empty">No live-data connections yet.</div>'}
    </div>

    <div class="card">
      <h2>Add a connection</h2>
      <label>Type</label>
      <select id="c-type">${Object.entries(types).map(([k, t]) => `<option value="${esc(k)}">${esc(t.label)}</option>`).join('')}</select>
      <div class="kv" id="c-help" style="margin:8px 0"></div>
      <div id="c-fields"></div>
      <label>Display label (shown as the answer's source)</label>
      <input id="c-label" placeholder="e.g. Current price list">
      <div class="mt"><button class="btn" id="c-add">Add connection</button></div>
      <div class="hint">Credentials are AES-256-GCM encrypted before storage. Shopify &amp; WooCommerce read the client's own public store endpoints — no keys needed. After adding, wire questions to this data in the "live intents" editor below.</div>
    </div>

    <div class="card">
      <h2>Wire questions to this data (live intents)</h2>
      <div class="kv" style="margin-bottom:10px">When a visitor's question contains one of the keywords, the bot queries the connector and answers with live values. Template placeholders: <code>{key}</code> (item name), <code>{value}</code> (its current value), <code>{url}</code>.</div>
      <div id="intents"></div>
      <div class="mt"><button class="btn small" id="intent-add">+ Add intent rule</button> <button class="btn" id="intent-save">Save intents</button></div>
    </div>`;

  // connector add form
  const typeSel = document.getElementById('c-type');
  const fieldsEl = document.getElementById('c-fields');
  const helpEl = document.getElementById('c-help');
  function renderFields() {
    const t = types[typeSel.value];
    helpEl.textContent = t.help;
    fieldsEl.innerHTML = t.fields.map(([name, lbl, inputType, required]) =>
      `<label>${esc(lbl)}${required ? ' *' : ''}</label><input id="cf-${esc(name)}" type="${inputType === 'password' ? 'password' : 'text'}">`
    ).join('');
  }
  renderFields();
  typeSel.addEventListener('change', renderFields);

  document.getElementById('c-add').addEventListener('click', async () => {
    const t = types[typeSel.value];
    const config = {};
    for (const [name] of t.fields) config[name] = document.getElementById('cf-' + name)?.value ?? '';
    try {
      await api('/api/admin/bots/' + encodeURIComponent(botId) + '/connectors', {
        method: 'POST',
        body: { type: typeSel.value, label: document.getElementById('c-label').value, config },
      });
      toast('Connection added — run a test');
      renderLive(main, botId);
    } catch (err) { toast(err.message, 'err'); }
  });
  box.querySelectorAll('[data-ct]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.ct;
      const el = document.getElementById('cres-' + id);
      btnBusy(btn, true, 'Testing…');
      try {
        const r = await api('/api/admin/connectors/' + encodeURIComponent(id) + '/test', { method: 'POST', body: {} });
        el.innerHTML = chipHtml(r.result.ok, r.result.ok ? 'Connection OK' : 'Connection FAILED', r.result.detail, r.result.latencyMs);
      } catch (err) { el.innerHTML = chipHtml(false, 'Test failed', err.message); }
      btnBusy(btn, false);
    });
  });
  box.querySelectorAll('[data-cen]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await api('/api/admin/connectors/' + encodeURIComponent(btn.dataset.cen), { method: 'PATCH', body: { enabled: btn.dataset.to === '1' } }); renderLive(main, botId); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  box.querySelectorAll('[data-cdel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this connection?')) return;
      try { await api('/api/admin/connectors/' + encodeURIComponent(btn.dataset.cdel), { method: 'DELETE' }); renderLive(main, botId); }
      catch (err) { toast(err.message, 'err'); }
    });
  });

  // intents editor
  const botRes = await api('/api/admin/bots/' + encodeURIComponent(botId));
  const intents = botRes.bot.live_intents || [];
  const intentEl = document.getElementById('intents');
  function intentRow(intent) {
    return `<div class="card tight" data-intent style="margin-bottom:8px">
      <div class="grid2">
        <div><label>Keywords (comma-separated)</label><input data-i-keywords value="${esc((intent.keywords || []).join(', '))}" placeholder="price, cost, how much"></div>
        <div>
          <label>Connector</label>
          <select data-i-conn>${connectors.map((c) => `<option value="${esc(c.id)}" ${intent.connector_id === c.id ? 'selected' : ''}>${esc(c.label || c.type)}</option>`).join('')}</select>
        </div>
      </div>
      <label>Answer template</label>
      <input data-i-tpl value="${esc(intent.template || '')}" placeholder="{key} currently costs {value}. Details: {url}">
      <div class="mt"><button class="btn danger small" data-intent-del>Remove rule</button></div>
    </div>`;
  }
  function drawIntents() {
    intentEl.innerHTML = intents.length ? intents.map(intentRow).join('') : '<div class="kv">No rules yet. Example: keywords "price, cost" → your price connector → template "{key} currently costs {value}."</div>';
    intentEl.querySelectorAll('[data-intent-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('[data-intent]');
        const idx = [...intentEl.querySelectorAll('[data-intent]')].indexOf(card);
        intents.splice(idx, 1);
        drawIntents();
      });
    });
  }
  drawIntents();
  document.getElementById('intent-add').addEventListener('click', () => { intents.push({ keywords: [], connector_id: connectors[0]?.id || '', template: '' }); drawIntents(); });
  document.getElementById('intent-save').addEventListener('click', async () => {
    const rows = [...intentEl.querySelectorAll('[data-intent]')];
    const payload = rows.map((row) => ({
      keywords: row.querySelector('[data-i-keywords]').value.split(',').map((s) => s.trim()).filter(Boolean),
      connector_id: row.querySelector('[data-i-conn]').value,
      template: row.querySelector('[data-i-tpl]').value,
    }));
    try {
      await api('/api/admin/bots/' + encodeURIComponent(botId), { method: 'PATCH', body: { live_intents: payload } });
      toast('Live intents saved');
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ============================ INBOX ============================

export async function renderInbox(main) {
  const bots = await loadBots();
  main.innerHTML = `
    <h1>Inbox</h1>
    <p class="sub">Conversations, unanswered questions (the learning loop) and captured leads.</p>
    <div class="tabs" role="tablist" aria-label="Inbox views">
      <button class="active" data-tab="conv" role="tab" aria-selected="true">Conversations</button>
      <button data-tab="unk" role="tab" aria-selected="false">Unknown questions</button>
      <button data-tab="leads" role="tab" aria-selected="false">Leads</button>
    </div>
    <div class="row wrap" style="margin-bottom:12px">
      <label style="margin:0">Bot</label>
      <select id="inbox-bot" style="width:auto;min-width:200px">
        <option value="">All bots</option>
        ${bots.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}
      </select>
      <input id="inbox-q" placeholder="Search messages…" style="width:220px" aria-label="Search messages">
      <span class="right"></span>
      <label style="margin:0">Keep messages</label>
      <input id="ret-days" type="number" min="7" max="3650" style="width:80px" value="180" aria-label="Message retention in days">
      <span class="kv">days</span>
      <button class="btn ghost small" id="ret-save">Save</button>
      <button class="btn ghost small" id="ret-purge">Purge now</button>
    </div>
    <div id="inbox-body"><span class="spin dark"></span></div>`;

  // E9: load + save the message-retention setting; "Purge now" runs the same
  // housekeeping the sampled automatic pass performs.
  api('/api/admin/settings').then((s) => {
    document.getElementById('ret-days').value = s.retention_days || 180;
  }).catch(() => { /* leave default */ });
  document.getElementById('ret-save').addEventListener('click', async () => {
    const days = Number(document.getElementById('ret-days').value);
    try {
      await api('/api/admin/settings', { method: 'POST', body: { retention_days: days } });
      toast(`Saved — messages older than ${days} days are removed automatically by housekeeping`);
    } catch (err) { toast(err.message, 'err'); }
  });
  document.getElementById('ret-purge').addEventListener('click', async (e) => {
    btnBusy(e.target, true, 'Purging…');
    try {
      const r = await api('/api/admin/maintenance', { method: 'POST', body: {} });
      toast(`Housekeeping done — ${r.purged.reduce((a, b) => a + b, 0)} stale rows removed`);
    } catch (err) { toast(err.message, 'err'); }
    btnBusy(e.target, false);
  });

  let tab = 'conv';
  async function draw() {
    const botId = document.getElementById('inbox-bot').value;
    const q = document.getElementById('inbox-q').value.trim();
    const el = document.getElementById('inbox-body');
    const qs = (extra) => {
      const p = new URLSearchParams();
      if (botId) p.set('botId', botId);
      if (extra) Object.entries(extra).forEach(([k, v]) => v && p.set(k, v));
      if (q && tab === 'conv') p.set('q', q);
      return p.toString();
    };
    try {
      if (tab === 'conv') {
        const r = await api('/api/admin/conversations?' + qs({ limit: '100' }));
        el.innerHTML = `<div class="card"><div class="tblwrap"><table>
          <tr><th>Time</th><th>Bot</th><th>Role</th><th>Layer</th><th>Message</th><th>ms</th></tr>
          ${r.messages.map((m) => `
            <tr><td style="white-space:nowrap">${esc(fmtDate(m.created_at))}</td>
            <td>${esc(m.bot_name)}</td>
            <td>${m.role === 'user' ? '👤' : '🤖'}</td>
            <td>${m.role === 'assistant' ? layerBadge(m.layer) : '—'}</td>
            <td>${esc(m.content)}</td>
            <td>${m.latency_ms ?? ''}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No conversations yet.</td></tr>'}
        </table></div></div>`;
      } else if (tab === 'unk') {
        const r = await api('/api/admin/unknown?' + qs());
        el.innerHTML = `<div class="card"><div class="kv" style="margin-bottom:8px">Questions the bot handed off. Write the right answer once → every future visitor gets it instantly.</div>
          ${r.unknown.length ? r.unknown.map((u) => `
            <div class="card tight" style="margin-bottom:10px">
              <div class="row wrap"><b>${esc(u.content)}</b><span class="chip idle">seen ${u.times}×</span><span class="chip idle">${esc(u.bot_name)}</span><span class="kv">${timeAgo(u.last_seen)}</span></div>
              <textarea data-draft="${esc(u.last_id)}" placeholder="Write the correct answer, or click Draft with LLM" style="margin-top:8px"></textarea>
              <div class="mt row wrap">
                <button class="btn ghost small" data-draftbtn="${esc(u.last_id)}">Draft with LLM</button>
                <button class="btn small" data-promote="${esc(u.last_id)}">Save as FAQ</button>
              </div>
            </div>`).join('') : '<div class="empty">Nothing unanswered — nice.</div>'}
        </div>`;
        el.querySelectorAll('[data-draftbtn]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btnBusy(btn, true, 'Drafting…');
            try {
              const rr = await api('/api/admin/storm/draft', { method: 'POST', body: { messageId: Number(btn.dataset.draftbtn) } });
              el.querySelector(`[data-draft="${btn.dataset.draftbtn}"]`).value = rr.answer || '';
              // C6: an empty draft always comes with a reason.
              if (rr.message) toast(rr.message, rr.answer ? '' : 'err');
            } catch (err) { toast(err.message, 'err'); }
            btnBusy(btn, false);
          });
        });
        el.querySelectorAll('[data-promote]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const ta = el.querySelector(`[data-draft="${btn.dataset.promote}"]`);
            if (!ta.value.trim()) return toast('Write or draft an answer first', 'err');
            btnBusy(btn, true, 'Saving…');
            try {
              await api('/api/admin/storm/promote', { method: 'POST', body: { messageId: Number(btn.dataset.promote), answer: ta.value } });
              toast('Promoted to FAQ');
              draw();
            } catch (err) { toast(err.message, 'err'); btnBusy(btn, false); }
          });
        });
      } else {
        const r = await api('/api/admin/leads?' + qs());
        el.innerHTML = `<div class="card">
          <div class="row wrap" style="margin-bottom:10px"><h2 style="margin:0">Leads (${r.leads.length})</h2><span class="right"></span>
          <a class="btn ghost small" href="/api/admin/leads/export?${botId ? 'botId=' + encodeURIComponent(botId) : ''}">Export CSV</a></div>
          <div class="tblwrap"><table>
            <tr><th>Time</th><th>Bot</th><th>Name</th><th>Email</th><th>Phone</th><th>Question</th></tr>
            ${r.leads.map((l) => `
              <tr><td style="white-space:nowrap">${esc(fmtDate(l.created_at))}</td><td>${esc(l.bot_name)}</td>
              <td>${esc(l.name || '—')}</td><td>${esc(l.email || '—')}</td><td>${esc(l.phone || '—')}</td><td>${esc(trunc(l.question || '', 80))}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No leads yet.</td></tr>'}
          </table></div></div>`;
      }
    } catch (err) {
      el.innerHTML = `<div class="card"><div class="err">${esc(err.message)}</div></div>`;
    }
  }

  document.querySelectorAll('.tabs button').forEach((t) => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.tabs button').forEach((x) => {
        x.classList.remove('active');
        x.setAttribute('aria-selected', 'false');
      });
      t.classList.add('active');
      t.setAttribute('aria-selected', 'true');
      tab = t.dataset.tab;
      draw();
    });
  });
  document.getElementById('inbox-bot').addEventListener('change', draw);
  document.getElementById('inbox-q').addEventListener('change', draw);
  draw();
}

// ============================ DEPLOY ============================

export async function renderDeploy(main, botId) {
  const bots = await loadBots();
  main.innerHTML = `<h1>Deploy</h1><p class="sub">Embed the widget, share a trial link, configure WhatsApp, export data.</p>${botPicker(bots, botId, 'deploy')}<div id="dp"></div>`;
  botId = wireBotPicker(() => document.getElementById('botpick'), bots, 'deploy');
  if (!botId) return;
  const box = document.getElementById('dp');

  const [botRes, waRes] = await Promise.all([
    api('/api/admin/bots/' + encodeURIComponent(botId)),
    api('/api/admin/whatsapp'),
  ]);
  const bot = botRes.bot;
  const wa = waRes.whatsapp;
  const snippet = `<script src="${location.origin}/widget.js" data-bot="${bot.id}" defer></script>`;
  const chatLink = `${location.origin}/chat/${bot.id}`;

  box.innerHTML = `
    <div class="card">
      <h2>1 · Embed on any website</h2>
      <p class="kv">Paste this line just before <code>&lt;/body&gt;</code>. Works on WordPress, Shopify (theme.liquid), Wix (Custom Code), Squarespace, Webflow, raw HTML.</p>
      <pre class="snippet" id="snip">${esc(snippet)}</pre>
      <div class="row mt"><button class="btn small" id="copy-snip">Copy snippet</button>
      <a class="btn ghost small" href="/demo/" target="_blank">Test on the demo page</a></div>
    </div>
    <div class="card">
      <h2>2 · Share a trial link (no install needed)</h2>
      <p class="kv">Send this to the client to try the bot instantly — it's the same engine, full page.</p>
      <pre class="snippet" id="clink">${esc(chatLink)}</pre>
      <div class="row mt"><button class="btn small" id="copy-link">Copy link</button><a class="btn ghost small" href="${esc(chatLink)}" target="_blank">Open chat</a></div>
    </div>
    <div class="card">
      <h2>3 · WhatsApp (optional, Premium)</h2>
      ${wa.configured ? '<div class="chip ok" style="margin-bottom:10px"><span class="dot"></span>configured — deliveries signature-verified</div>' : '<div class="chip idle" style="margin-bottom:10px"><span class="dot"></span>not configured</div>'}
      <div class="grid2">
        <div><label>Meta phone-number ID</label><input id="wa-num" value="${esc(wa.numberId || '')}" placeholder="${wa.numberId ? 'saved — leave blank to keep' : 'e.g. 123456789012345'}"></div>
        <div><label>Webhook verify token (you invent this)</label><input id="wa-vt" placeholder="${wa.verifyTokenSet ? 'saved — leave blank to keep' : 'any random string'}"></div>
        <div><label>Meta access token</label><input id="wa-tok" type="password" placeholder="${wa.configured ? 'saved — leave blank to keep' : 'paste token'}"></div>
        <div><label>Meta app secret (required)</label>
          <input id="wa-appsecret" type="password" placeholder="${wa.appSecretSet ? 'saved — leave blank to keep' : 'App Settings → Basic → App secret'}">
          <div class="hint">Required (D7): with the app secret saved, every delivery is signature-verified and forged webhooks get a 401. Without it the webhook stays inactive. Find it in Meta → your app → App Settings → Basic.</div>
        </div>
        <div>
          <label>Answering bot for WhatsApp</label>
          <select id="wa-bot"><option value="">— none —</option>
            ${bots.map((b) => `<option value="${esc(b.id)}" ${wa.botId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="mt row wrap"><button class="btn small" id="wa-save">Save WhatsApp config</button><button class="btn danger small" id="wa-clear">Clear</button></div>
      <div class="kv mt">In Meta: Webhooks → Callback URL <code>${esc(location.origin)}${esc(wa.callbackUrl)}</code> · Verify token as above · subscribe to the <b>messages</b> field. Free tier: 1,000 service messages/month per number (Meta pricing, verified).</div>
    </div>
    <div class="card">
      <h2>4 · Data portability</h2>
      <div class="row wrap">
        <a class="btn ghost small" href="/api/admin/bots/${encodeURIComponent(bot.id)}/export">Export this bot's data (JSON)</a>
        <span class="kv">Knowledge + conversations + leads. Connector configs and API keys are excluded for security.</span>
      </div>
    </div>`;

  document.getElementById('copy-snip').addEventListener('click', () => copyText(snippet));
  document.getElementById('copy-link').addEventListener('click', () => copyText(chatLink));
  document.getElementById('wa-save').addEventListener('click', async () => {
    try {
      const bodyData = { botId: document.getElementById('wa-bot').value };
      // Blank fields mean "keep the saved value" (the placeholders say so);
      // the server only patches fields that are present and non-empty.
      const num = document.getElementById('wa-num').value.trim();
      if (num) bodyData.numberId = num;
      const vt = document.getElementById('wa-vt').value.trim();
      if (vt) bodyData.verifyToken = vt;
      const tok = document.getElementById('wa-tok').value.trim();
      if (tok) bodyData.token = tok;
      const appSecret = document.getElementById('wa-appsecret').value.trim();
      if (appSecret) bodyData.appSecret = appSecret;
      // D7: the webhook rejects deliveries without an app secret, so a save
      // that would leave the channel token-only is refused here.
      if (!appSecret && !wa.appSecretSet && (tok || wa.configured)) {
        toast('The Meta app secret is required — get it in Meta → App Settings → Basic.', 'err');
        return;
      }
      await api('/api/admin/whatsapp', { method: 'POST', body: bodyData });
      toast('WhatsApp configuration saved');
      renderDeploy(main, botId);
    } catch (err) { toast(err.message, 'err'); }
  });
  document.getElementById('wa-clear').addEventListener('click', async () => {
    if (!confirm('Clear WhatsApp configuration?')) return;
    try { await api('/api/admin/whatsapp', { method: 'DELETE' }); renderDeploy(main, botId); }
    catch (err) { toast(err.message, 'err'); }
  });
}
