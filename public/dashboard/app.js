// SNAP dashboard — app shell: boot, auth screens, router, Home/Health,
// Bots, Bot settings and LLM Providers pages. Knowledge / Live data / Inbox /
// Deploy pages live in pages.js.

import { esc, api, toast, chipHtml, timeAgo, copyText, btnBusy } from './helpers.js';
import { renderKnowledge, renderLive, renderInbox, renderDeploy } from './pages.js';

const appEl = document.getElementById('app');
let session = { initialized: false, authenticated: false, version: '' };

async function boot() {
  try { session = await api('/api/admin/state'); }
  catch { session = { initialized: false, authenticated: false }; }
  if (!session.initialized) return renderSetup();
  if (!session.authenticated) return renderLogin();
  renderShell();
  route();
}

// --- auth screens ---

function authCard(inner) {
  appEl.innerHTML = `<div class="auth-wrap"><div class="auth-card">${inner}<div class="err" id="autherr"></div></div></div>`;
}

function renderSetup() {
  authCard(`
    <div class="logo">SNAP</div>
    <p>Welcome! Choose an admin password to protect this dashboard. This is the only
       credential you'll ever create — everything else runs on the free tier with no keys.</p>
    <form id="f">
      <label>Admin password (min 8 characters)</label>
      <input type="password" id="pw" autofocus autocomplete="new-password">
      <label>Setup token (one-time)</label>
      <input type="text" id="stok" autocomplete="off" placeholder="printed in the Worker logs">
      <div class="hint">C5 — first-run protection: the token was generated when you opened this
      screen and printed to the Worker logs. Locally: the <code>wrangler dev</code> terminal.
      Deployed: run <code>npx wrangler tail</code> and reload this page, or set a
      <code>SETUP_TOKEN</code> environment variable and use its value.</div>
      <div class="mt"><button class="btn" style="width:100%">Set password and start</button></div>
    </form>`);
  document.getElementById('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/setup', { method: 'POST', body: { password: document.getElementById('pw').value, setupToken: document.getElementById('stok').value.trim() } });
      await boot();
    } catch (err) {
      document.getElementById('autherr').textContent = err.message;
    }
  });
}

function renderLogin() {
  authCard(`
    <div class="logo">SNAP</div>
    <p>Sign in to the dashboard.</p>
    <form id="f">
      <label>Admin password</label>
      <input type="password" id="pw" autofocus autocomplete="current-password">
      <div class="mt"><button class="btn" style="width:100%">Sign in</button></div>
    </form>`);
  document.getElementById('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/login', { method: 'POST', body: { password: document.getElementById('pw').value } });
      await boot();
    } catch (err) {
      document.getElementById('autherr').textContent = err.message;
    }
  });
}

// --- shell + router ---

function renderShell() {
  appEl.innerHTML = `
    <div class="layout">
      <nav class="sidebar" aria-label="Dashboard sections">
        <div class="logo">SNAP<span>bot</span></div>
        <a class="nav" href="#/">Home</a>
        <a class="nav" href="#/bots">Bots</a>
        <a class="nav" href="#/providers">LLM Providers</a>
        <a class="nav" href="#/inbox">Inbox</a>
        <a class="nav" href="#/account">Account</a>
        <div class="spacer"></div>
        <div class="ver">v${esc(session.version || '1.0.0')} · free tier</div>
        <a class="nav" href="#" id="logout">Sign out</a>
      </nav>
      <main class="main" id="main"></main>
    </div>`;
  document.getElementById('logout').addEventListener('click', async (e) => {
    e.preventDefault();
    try { await api('/api/admin/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
    await boot();
  });
}

function setActive(hash) {
  const map = { '#/': '#/', '#/bots': '#/bots', '#/providers': '#/providers', '#/inbox': '#/inbox', '#/account': '#/account' };
  document.querySelectorAll('.sidebar a.nav').forEach((a) => {
    const active = map[hash] === a.getAttribute('href');
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

async function route() {
  const hash = location.hash || '#/';
  setActive(hash);
  const main = document.getElementById('main');
  if (!main) return;
  const parts = hash.replace(/^#\//, '').split('/');
  try {
    if (parts[0] === '') return await pageHome(main);
    if (parts[0] === 'bots') return await pageBots(main);
    if (parts[0] === 'bot' && parts[1]) return await pageBotSettings(main, decodeURIComponent(parts[1]));
    if (parts[0] === 'knowledge') return await renderKnowledge(main, decodeURIComponent(parts[1] || ''));
    if (parts[0] === 'live') return await renderLive(main, decodeURIComponent(parts[1] || ''));
    if (parts[0] === 'providers') return await pageProviders(main);
    if (parts[0] === 'inbox') return await renderInbox(main);
    if (parts[0] === 'deploy' && parts[1]) return await renderDeploy(main, decodeURIComponent(parts[1]));
    if (parts[0] === 'account') return await pageAccount(main);
    location.hash = '#/';
  } catch (err) {
    if (err.status === 401) return renderLogin();
    main.innerHTML = `<div class="card"><div class="err">${esc(err.message)}${err.detail ? '<br>' + esc(err.detail) : ''}</div></div>`;
  }
}
window.addEventListener('hashchange', route);

// --- Home: onboarding checklist + system health ---

async function pageHome(main) {
  main.innerHTML = '<h1>Home</h1><p class="sub">System status and setup checklist.</p><div id="boot"><span class="spin dark"></span></div>';
  const [botsRes, provRes] = await Promise.all([api('/api/admin/bots'), api('/api/admin/providers')]);
  const bots = botsRes.bots;
  const providers = provRes.providers;
  const hasBot = bots.length > 0;
  const hasKnowledge = bots.some((b) => b.chunk_count > 0);
  const hasProvider = providers.some((p) => p.is_default && p.enabled);
  const targetBot = bots[0];

  const steps = [
    { done: hasBot, text: 'Create your first bot', link: '#/bots' },
    { done: hasKnowledge, text: 'Add knowledge (documents, pages, FAQs)', link: targetBot ? '#/knowledge/' + encodeURIComponent(targetBot.id) : '#/bots' },
    { done: hasProvider, text: 'Set an LLM provider (Workers AI works deployed, with no key)', link: '#/providers' },
    { done: false, text: 'Connect live data — prices & stock', link: targetBot ? '#/live/' + encodeURIComponent(targetBot.id) : '#/bots', optional: true },
    { done: false, text: 'Copy the embed snippet to a website', link: targetBot ? '#/deploy/' + encodeURIComponent(targetBot.id) : '#/bots' },
  ];

  main.innerHTML = `
    <h1>Home</h1>
    <p class="sub">Everything below runs on the Cloudflare free tier — the bot, its knowledge, the dashboard.</p>
    <div class="card">
      <h2>Setup checklist</h2>
      <ul class="checklist">
        ${steps.map((s) => `
          <li class="${s.done ? 'done' : 'todo'}">
            <span class="mark">${s.done ? '✓' : s.optional ? '○' : '•'}</span>
            <span>${esc(s.text)}${s.optional ? ' <span class="kv">(optional)</span>' : ''} — <a href="${s.link}">open</a></span>
          </li>`).join('')}
      </ul>
    </div>
    <div class="card">
      <div class="row wrap">
        <h2 style="margin:0">System health</h2>
        <span class="right"></span>
        <button class="btn small" id="runhealth">Run health check</button>
      </div>
      <div id="health" aria-live="polite"><div class="kv">Not checked yet in this session. The health check tests D1, embeddings, the default LLM, WhatsApp config and every enabled connector — n8n-style, one status line each.</div></div>
    </div>
    <div class="card">
      <h2>Quick links</h2>
      <div class="row wrap">
        ${bots.map((b) => `<a class="btn ghost small" href="#/knowledge/${encodeURIComponent(b.id)}">⚙ Knowledge: ${esc(b.name)}</a>`).join('')}
        <a class="btn ghost small" href="/demo/" target="_blank">🧪 Widget test page</a>
      </div>
    </div>`;

  document.getElementById('runhealth').addEventListener('click', async (e) => {
    btnBusy(e.target, true, 'Checking…');
    try {
      const r = await api('/api/admin/health');
      const el = document.getElementById('health');
      el.innerHTML = r.items.map((it) => `
        <div style="padding:8px 0;border-bottom:1px solid var(--line)">
          ${chipHtml(it.ok, it.label + (it.required ? '' : ' (optional)'), it.detail, it.latencyMs, it.degraded)}
        </div>`).join('')
        + `<div class="kv mt">Usage today — chats: ${r.usage.chats} · LLM calls: ${r.usage.llm_calls} · embeddings: ${r.usage.embed_calls} · leads: ${r.usage.leads}</div>`;
    } catch (err) {
      toast(err.message, 'err');
    }
    btnBusy(e.target, false);
  });
}

// --- Bots ---

async function pageBots(main) {
  const r = await api('/api/admin/bots');
  main.innerHTML = `
    <h1>Bots</h1>
    <p class="sub">Each bot = one chat widget with its own knowledge, live data, branding and links.</p>
    <div class="card">
      <h2>Create a bot</h2>
      <div class="row">
        <input id="nb-name" placeholder="Bot name, e.g. “Acme Bakery”">
        <button class="btn" id="nb-create">Create</button>
      </div>
    </div>
    <div class="card">
      <h2>Your bots (${r.bots.length})</h2>
      ${r.bots.length ? `<div class="tblwrap"><table>
        <tr><th>Bot</th><th>Status</th><th>Docs</th><th>Chunks</th><th>FAQs</th><th>Questions</th><th style="min-width:280px">Actions</th></tr>
        ${r.bots.map((b) => `
          <tr>
            <td><b>${esc(b.name)}</b><div class="kv">${esc(b.id)}</div></td>
            <td>${b.active ? '<span class="chip ok"><span class="dot"></span>active</span>' : '<span class="chip idle"><span class="dot"></span>inactive</span>'}</td>
            <td>${b.doc_count}</td><td>${b.chunk_count}</td><td>${b.faq_count}</td><td>${b.question_count}</td>
            <td>
              <div class="row wrap">
                <a class="btn ghost small" href="#/knowledge/${encodeURIComponent(b.id)}">Knowledge</a>
                <a class="btn ghost small" href="#/live/${encodeURIComponent(b.id)}">Live data</a>
                <a class="btn ghost small" href="#/deploy/${encodeURIComponent(b.id)}">Deploy</a>
                <a class="btn ghost small" href="#/bot/${encodeURIComponent(b.id)}">Settings</a>
                <button class="btn danger small" data-del="${esc(b.id)}" data-name="${esc(b.name)}">Delete</button>
              </div>
            </td>
          </tr>`).join('')}
      </table></div>` : '<div class="empty">No bots yet.</div>'}
    </div>`;

  document.getElementById('nb-create').addEventListener('click', async () => {
    const name = document.getElementById('nb-name').value.trim();
    if (!name) return toast('Enter a bot name', 'err');
    try {
      await api('/api/admin/bots', { method: 'POST', body: { name } });
      toast('Bot created — now add knowledge');
      route();
    } catch (err) { toast(err.message, 'err'); }
  });
  main.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`Delete bot "${btn.dataset.name}" with ALL its knowledge, conversations and leads? This cannot be undone.`)) return;
      try {
        await api('/api/admin/bots/' + encodeURIComponent(btn.dataset.del), { method: 'DELETE' });
        toast('Bot deleted');
        route();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// --- Bot settings ---

async function pageBotSettings(main, botId) {
  const [botRes, provRes] = await Promise.all([api('/api/admin/bots/' + encodeURIComponent(botId)), api('/api/admin/providers')]);
  const b = botRes.bot;
  const providers = provRes.providers;
  const cascade = b.cascade || {};

  main.innerHTML = `
    <h1>Bot settings — ${esc(b.name)}</h1>
    <p class="sub">Behaviour, thresholds and branding. <a href="#/bots">← all bots</a></p>
    <div class="card">
      <h2>Basics</h2>
      <label>Name</label><input id="f-name" value="${esc(b.name)}">
      <label>Greeting (first message visitors see)</label><textarea id="f-greeting">${esc(b.greeting)}</textarea>
      <label>Persona / system prompt</label><textarea id="f-persona">${esc(b.persona)}</textarea>
      <div class="hint">The LLM layer uses this. The deterministic layers (FAQ, excerpts) ignore it.</div>
      <label>Refused topics (comma-separated — the bot politely declines these)</label>
      <input id="f-refuse" value="${esc((b.refuse_topics || []).join(', '))}">
    </div>
    <div class="card">
      <h2>Answer engine (Cascade)</h2>
      <div class="grid2">
        <div>
          <label>FAQ (storm) match threshold</label>
          <input id="f-storm" type="number" step="0.01" min="0.5" max="0.99" value="${esc(cascade.stormThreshold ?? 0.88)}">
          <div class="hint">Above this similarity → instant precomputed answer. Lower = more FAQ hits.</div>
        </div>
        <div>
          <label>Retrieval threshold</label>
          <input id="f-retr" type="number" step="0.01" min="0.1" max="0.99" value="${esc(cascade.retrievalThreshold ?? 0.75)}">
          <div class="hint">Above this → verbatim excerpt with citation, or LLM synthesis.</div>
        </div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;margin-top:14px;font-weight:600">
        <input type="checkbox" id="f-llmen" style="width:auto" ${cascade.llmEnabled !== false ? 'checked' : ''}> Allow LLM synthesis (layer L3)
      </label>
    </div>
    <div class="card">
      <h2>Embeddings &amp; LLM for this bot</h2>
      <div class="grid2">
        <div>
          <label>Embedding provider</label>
          <select id="f-embprov">
            <option value="auto" ${b.embedding_provider === 'auto' ? 'selected' : ''}>auto (Workers AI → offline fallback)</option>
            <option value="hash" ${b.embedding_provider === 'hash' ? 'selected' : ''}>offline hashing (no network)</option>
            <option value="workers-ai" ${b.embedding_provider === 'workers-ai' ? 'selected' : ''}>Workers AI only</option>
            ${providers.filter((p) => p.kind === 'openai').map((p) => `<option value="${esc(p.id)}" ${b.embedding_provider === p.id ? 'selected' : ''}>provider: ${esc(p.label)}</option>`).join('')}
          </select>
          <div class="hint">Changing this requires a <b>reindex</b> on the Knowledge page — the reindex re-embeds both documents and FAQ entries, so FAQ matching keeps working.</div>
        </div>
        <div>
          <label>Embedding model</label>
          <input id="f-embmodel" value="${esc(b.embedding_model || '')}" placeholder="e.g. text-embedding-3-small or @cf/baai/bge-m3">
          <div class="hint">For an OpenAI-compatible provider: its embedding model name. For
          <b>Workers AI only</b>: <code>@cf/baai/bge-small-en-v1.5</code> (default),
          <code>@cf/baai/bge-base-en-v1.5</code>, or <code>@cf/baai/bge-m3</code>
          (multilingual — best for non-English content, F15). Changing it requires a reindex.</div>
        </div>
      </div>
      <label>LLM provider for this bot</label>
      <select id="f-llmprov">
        <option value="">account default</option>
        ${providers.map((p) => `<option value="${esc(p.id)}" ${b.llm_provider_id === p.id ? 'selected' : ''}>${esc(p.label)} (${esc(p.model)})</option>`).join('')}
      </select>
    </div>
    <div class="card">
      <h2>Branding</h2>
      <div class="grid2">
        <div><label>Title</label><input id="f-btitle" value="${esc((b.brand || {}).title || b.name)}"></div>
        <div><label>Accent color</label><input id="f-bcolor" value="${esc((b.brand || {}).color || '#4f46e5')}"></div>
        <div><label>Logo URL (optional)</label><input id="f-blogo" value="${esc((b.brand || {}).logoUrl || '')}"></div>
        <div>
          <label>Position</label>
          <select id="f-bpos">
            <option value="br" ${(b.brand || {}).position !== 'bl' ? 'selected' : ''}>bottom right</option>
            <option value="bl" ${(b.brand || {}).position === 'bl' ? 'selected' : ''}>bottom left</option>
          </select>
        </div>
      </div>
    </div>
    <div class="row"><button class="btn" id="save">Save settings</button><span id="savenote" class="kv"></span></div>`;

  document.getElementById('save').addEventListener('click', async (e) => {
    btnBusy(e.target, true, 'Saving…');
    try {
      const r = await api('/api/admin/bots/' + encodeURIComponent(botId), {
        method: 'PATCH',
        body: {
          name: document.getElementById('f-name').value,
          greeting: document.getElementById('f-greeting').value,
          persona: document.getElementById('f-persona').value,
          refuse_topics: document.getElementById('f-refuse').value.split(',').map((s) => s.trim()).filter(Boolean),
          cascade: {
            stormThreshold: Number(document.getElementById('f-storm').value),
            retrievalThreshold: Number(document.getElementById('f-retr').value),
            llmEnabled: document.getElementById('f-llmen').checked,
          },
          embedding_provider: document.getElementById('f-embprov').value,
          embedding_model: document.getElementById('f-embmodel').value.trim() || null,
          llm_provider_id: document.getElementById('f-llmprov').value || null,
          brand: {
            title: document.getElementById('f-btitle').value,
            color: document.getElementById('f-bcolor').value,
            logoUrl: document.getElementById('f-blogo').value.trim(),
            position: document.getElementById('f-bpos').value,
          },
        },
      });
      toast('Saved');
      if (r.needsReindex) {
        document.getElementById('savenote').innerHTML = 'Embedding setting changed — <a href="#/knowledge/' + encodeURIComponent(botId) + '">reindex the knowledge now</a>.';
      }
    } catch (err) { toast(err.message, 'err'); }
    btnBusy(e.target, false);
  });
}

// --- LLM Providers ---

const PRESETS = {
  'Groq (free tier)': { base_url: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  'Gemini (OpenAI-compatible)': { base_url: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.5-flash' },
  'OpenRouter (free models)': { base_url: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.3-70b-instruct:free' },
  'OpenAI': { base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  'Ollama (local)': { base_url: 'http://localhost:11434/v1', model: 'llama3.1' },
};

async function pageProviders(main) {
  const r = await api('/api/admin/providers');
  main.innerHTML = `
    <h1>LLM Providers</h1>
    <p class="sub">Any OpenAI-compatible endpoint works: set a base URL, key and model.
       The built-in Cloudflare Workers AI needs no key at all (deployed default).</p>
    <div class="card">
      <h2>Configured providers (${r.providers.length})</h2>
      ${r.providers.length ? r.providers.map((p) => `
        <div class="card tight" style="margin-bottom:10px">
          <div class="row wrap">
            <b>${esc(p.label)}</b>
            <span class="chip idle">${esc(p.kind)}</span>
            ${p.is_default ? '<span class="chip ok"><span class="dot"></span>default</span>' : ''}
            ${p.enabled ? '' : '<span class="chip warn"><span class="dot"></span>disabled</span>'}
            <span class="right"></span>
            <button class="btn ghost small" data-test="${esc(p.id)}">Test</button>
            ${p.is_default ? '' : `<button class="btn ghost small" data-def="${esc(p.id)}">Make default</button>`}
            <button class="btn ghost small" data-en="${esc(p.id)}" data-to="${p.enabled ? '0' : '1'}">${p.enabled ? 'Disable' : 'Enable'}</button>
            <button class="btn danger small" data-del="${esc(p.id)}">Delete</button>
          </div>
          <div class="kv">model: <code>${esc(p.model)}</code>${p.base_url ? ' · base: <code>' + esc(p.base_url) + '</code>' : ''}${p.apiKeyMasked ? ' · key: <code>' + esc(p.apiKeyMasked) + '</code>' : ' · no key (built-in)'}${p.embedding_model ? ' · embeddings: <code>' + esc(p.embedding_model) + '</code>' : ''}</div>
          <div class="kv" id="tres-${esc(p.id)}"></div>
        </div>`).join('') : '<div class="empty">None configured.</div>'}
    </div>
    <div class="card">
      <h2>Add a provider</h2>
      <label>Kind</label>
      <select id="p-kind">
        <option value="openai">OpenAI-compatible endpoint (key required)</option>
        <option value="workers-ai">Cloudflare Workers AI (built-in, no key — needs deployment)</option>
      </select>
      <label>Label</label><input id="p-label" placeholder="e.g. Groq free">
      <label>Preset (optional — fills base URL + model)</label>
      <select id="p-preset"><option value="">— choose —</option>${Object.keys(PRESETS).map((k) => `<option>${esc(k)}</option>`).join('')}</select>
      <div class="grid2">
        <div><label>Base URL</label><input id="p-base" placeholder="https://api.groq.com/openai/v1"></div>
        <div><label>Model</label><input id="p-model" placeholder="llama-3.3-70b-versatile"></div>
        <div><label>API key</label><input id="p-key" type="password" placeholder="stored encrypted"></div>
        <div><label>Embeddings model (optional)</label><input id="p-embmodel" placeholder="e.g. text-embedding-3-small"></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;margin-top:14px">
        <input type="checkbox" id="p-default" style="width:auto"> Make default
      </label>
      <div class="mt"><button class="btn" id="p-add">Add provider</button></div>
      <div class="hint">Model names change often — check the provider's docs. Keys are AES-256-GCM encrypted before storage.</div>
    </div>`;

  document.getElementById('p-preset').addEventListener('change', (e) => {
    const p = PRESETS[e.target.value];
    if (p) {
      document.getElementById('p-base').value = p.base_url;
      document.getElementById('p-model').value = p.model;
    }
  });
  document.getElementById('p-kind').addEventListener('change', (e) => {
    const isWa = e.target.value === 'workers-ai';
    document.getElementById('p-base').disabled = isWa;
    document.getElementById('p-key').disabled = isWa;
    if (isWa) document.getElementById('p-model').value = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  });

  document.getElementById('p-add').addEventListener('click', async () => {
    try {
      await api('/api/admin/providers', {
        method: 'POST',
        body: {
          kind: document.getElementById('p-kind').value,
          label: document.getElementById('p-label').value,
          base_url: document.getElementById('p-base').value,
          model: document.getElementById('p-model').value,
          apiKey: document.getElementById('p-key').value,
          embeddingModel: document.getElementById('p-embmodel').value,
          isDefault: document.getElementById('p-default').checked,
        },
      });
      toast('Provider added');
      route();
    } catch (err) { toast(err.message, 'err'); }
  });

  main.querySelectorAll('[data-test]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.test;
      const el = document.getElementById('tres-' + id);
      btnBusy(btn, true, 'Testing…');
      try {
        const r = await api('/api/admin/providers/' + encodeURIComponent(id) + '/test', { method: 'POST', body: {} });
        el.innerHTML = chipHtml(r.result.ok, 'LLM reachable', r.result.sample, r.result.latencyMs);
      } catch (err) {
        el.innerHTML = chipHtml(false, 'Test failed', err.message + (err.detail ? ' — ' + err.detail : ''));
      }
      btnBusy(btn, false);
    });
  });
  main.querySelectorAll('[data-def]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await api('/api/admin/providers/' + encodeURIComponent(btn.dataset.def), { method: 'PATCH', body: { isDefault: true } }); route(); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  main.querySelectorAll('[data-en]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await api('/api/admin/providers/' + encodeURIComponent(btn.dataset.en), { method: 'PATCH', body: { enabled: btn.dataset.to === '1' } }); route(); }
      catch (err) { toast(err.message, 'err'); }
    });
  });
  main.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this provider?')) return;
      try {
        const r = await api('/api/admin/providers/' + encodeURIComponent(btn.dataset.del), { method: 'DELETE' });
        toast(r.note || 'Deleted');
        route();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// --- Account ---

async function pageAccount(main) {
  main.innerHTML = `
    <h1>Account</h1>
    <p class="sub">Change the dashboard password. All sessions are signed out afterwards.</p>
    <div class="card" style="max-width:420px">
      <label>Current password</label><input type="password" id="cur">
      <label>New password (min 8 chars)</label><input type="password" id="next">
      <div class="mt"><button class="btn" id="chpw">Change password</button></div>
    </div>`;
  document.getElementById('chpw').addEventListener('click', async () => {
    try {
      await api('/api/admin/password', {
        method: 'POST',
        body: { current: document.getElementById('cur').value, next: document.getElementById('next').value },
      });
      await boot();
    } catch (err) { toast(err.message, 'err'); }
  });
}

boot();
