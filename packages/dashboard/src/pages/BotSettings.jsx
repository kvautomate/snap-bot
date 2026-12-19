import React, { useEffect, useState } from 'react';
import { rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Bot settings: identity/persona, thresholds, memory, crawl schedule, provider
// keys (LLM + embeddings), refusal topics, live-data intents (legacy keyword
// routing), FAQ storm management.
export default function BotSettings({ wsId, deploymentId, dep, bot, reloadBot }) {
  const botId = dep.deployment.resources.botId;
  const [form, setForm] = useState(null);
  const [providers, setProviders] = useState(null);
  const [newProv, setNewProv] = useState({ kind: 'openai', label: '', baseUrl: '', model: '', apiKey: '', embeddingModel: '', isDefault: false });
  const [storm, setStorm] = useState(null);
  const [stormEntry, setStormEntry] = useState({ question: '', answer: '' });
  const [stormCount, setStormCount] = useState(5);
  const toast = useToastPush();

  useEffect(() => {
    if (!bot) return;
    setForm({
      name: bot.name || '', greeting: bot.greeting || '', persona: bot.persona || '',
      refuse_topics: (bot.refuse_topics || []).join(', '),
      memory_turns: bot.memory_turns ?? 8,
      stormThreshold: (bot.cascade && bot.cascade.stormThreshold) ?? 0.88,
      retrievalThreshold: (bot.cascade && bot.cascade.retrievalThreshold) ?? 0.75,
      llmEnabled: (bot.cascade && bot.cascade.llmEnabled) !== false,
      embedding_provider: bot.embedding_provider || 'auto',
      embedding_model: bot.embedding_model || '',
      llm_provider_id: bot.llm_provider_id || '',
      crawl_interval_hours: bot.crawl_interval_hours || 0,
      crawl_root: bot.crawl_root || '',
    });
    loadProviders();
    loadStorm();
  }, [bot]);

  async function loadProviders() {
    try {
      const j = await rapi(wsId, deploymentId, 'providers');
      setProviders(j.providers || []);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function loadStorm() {
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/storm`);
      setStorm(j.entries || []);
    } catch (e) { /* ignore */ }
  }

  function set(k, v) { setForm((f) => ({ ...f, [k]: v })); }

  async function save() {
    try {
      await rapi(wsId, deploymentId, `bots/${botId}`, {
        method: 'PATCH',
        body: {
          name: form.name,
          greeting: form.greeting,
          persona: form.persona,
          refuse_topics: form.refuse_topics.split(',').map((s) => s.trim()).filter(Boolean),
          memory_turns: Number(form.memory_turns),
          embedding_provider: form.embedding_provider,
          embedding_model: form.embedding_model,
          llm_provider_id: form.llm_provider_id || null,
          crawl_interval_hours: Number(form.crawl_interval_hours),
          crawl_root: form.crawl_root,
          cascade: {
            stormThreshold: Number(form.stormThreshold),
            retrievalThreshold: Number(form.retrievalThreshold),
            llmEnabled: form.llmEnabled,
          },
        },
      });
      toast('Settings saved.');
      reloadBot();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function addProvider() {
    try {
      const j = await rapi(wsId, deploymentId, 'providers', { body: newProv });
      toast('Provider added.');
      setNewProv({ kind: 'openai', label: '', baseUrl: '', model: '', apiKey: '', embeddingModel: '', isDefault: false });
      loadProviders();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function testProvider(id) {
    try {
      const j = await rapi(wsId, deploymentId, `providers/${id}/test`, { method: 'POST', body: {} });
      toast(`Provider OK (${j.latencyMs} ms): ${j.sample}`);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function deleteProvider(id) {
    if (!confirm('Delete this provider?')) return;
    await rapi(wsId, deploymentId, `providers/${id}`, { method: 'DELETE' });
    loadProviders();
  }

  async function makeDefault(id) {
    await rapi(wsId, deploymentId, `providers/${id}`, { method: 'PATCH', body: { isDefault: true } });
    loadProviders();
  }

  async function addStorm(manual = true) {
    try {
      await rapi(wsId, deploymentId, `bots/${botId}/storm`, {
        body: manual ? stormEntry : { generate: true, count: Number(stormCount) || 5 },
      });
      toast(manual ? 'FAQ entry added.' : 'FAQ entries generated.');
      setStormEntry({ question: '', answer: '' });
      loadStorm();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function deleteStorm(id) {
    await rapi(wsId, deploymentId, `storm/${id}`, { method: 'DELETE' });
    loadStorm();
  }

  if (!form) return <p className="sub">Loading settings…</p>;

  return (
    <>
      <h2>Identity &amp; behavior</h2>
      <div className="card">
        <label>Bot name</label>
        <input type="text" value={form.name} onChange={(e) => set('name', e.target.value)} />
        <label>Greeting (first message in the widget)</label>
        <input type="text" value={form.greeting} onChange={(e) => set('greeting', e.target.value)} />
        <label>Persona / system instructions</label>
        <textarea rows={3} value={form.persona} onChange={(e) => set('persona', e.target.value)} />
        <label>Refusal topics (comma-separated keywords — the bot refuses these outright)</label>
        <input type="text" value={form.refuse_topics} onChange={(e) => set('refuse_topics', e.target.value)} />
        <div className="grid2">
          <div>
            <label>Memory turns (recent conversation context)</label>
            <input type="number" min="0" max="30" value={form.memory_turns} onChange={(e) => set('memory_turns', e.target.value)} />
          </div>
          <div>
            <label>FAQ match threshold ({form.stormThreshold})</label>
            <input type="number" step="0.01" min="0" max="1" value={form.stormThreshold} onChange={(e) => set('stormThreshold', e.target.value)} />
          </div>
          <div>
            <label>Retrieval confidence threshold ({form.retrievalThreshold})</label>
            <input type="number" step="0.01" min="0" max="1" value={form.retrievalThreshold} onChange={(e) => set('retrievalThreshold', e.target.value)} />
          </div>
          <div>
            <label>LLM synthesis</label>
            <select value={form.llmEnabled ? 'yes' : 'no'} onChange={(e) => set('llmEnabled', e.target.value === 'yes')}>
              <option value="yes">Enabled (with strict grounding)</option>
              <option value="no">Disabled (verbatim answers only)</option>
            </select>
          </div>
          <div>
            <label>Scheduled re-crawl interval (hours, 0 = off)</label>
            <input type="number" min="0" max="168" value={form.crawl_interval_hours} onChange={(e) => set('crawl_interval_hours', e.target.value)} />
          </div>
          <div>
            <label>Re-crawl root URL</label>
            <input type="text" value={form.crawl_root} onChange={(e) => set('crawl_root', e.target.value)} placeholder="https://example.com" />
          </div>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn" onClick={save}>Save settings</button>
        </div>
      </div>

      <h2>AI providers</h2>
      <p className="sub">Chat and embedding backends. Workers AI (built-in, no key) is the default; add any OpenAI-compatible provider or Anthropic. Keys are encrypted at rest and shown masked only.</p>
      {providers && (
        <div className="card tablewrap">
          <table>
            <thead><tr><th>Provider</th><th>Kind</th><th>Model</th><th>Default</th><th></th></tr></thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <td><b>{p.label}</b>{p.apiKey ? '' : <span className="sub"> (no key)</span>}</td>
                  <td>{p.kind}</td>
                  <td className="mono">{p.model}</td>
                  <td>{p.is_default ? <span className="pill ok">default</span> : ''}</td>
                  <td>
                    <button className="btn sm secondary" onClick={() => testProvider(p.id)}>Test</button>{' '}
                    {!p.is_default && <button className="btn sm secondary" onClick={() => makeDefault(p.id)}>Make default</button>}{' '}
                    <button className="btn sm danger" onClick={() => deleteProvider(p.id)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="card">
        <b>Add provider</b>
        <div className="grid2">
          <div>
            <label>Kind</label>
            <select value={newProv.kind} onChange={(e) => setNewProv({ ...newProv, kind: e.target.value })}>
              <option value="openai">OpenAI-compatible (OpenAI/Gemini/Groq/OpenRouter/…)</option>
              <option value="anthropic">Anthropic (Claude)</option>
            </select>
          </div>
          <div>
            <label>Label</label>
            <input type="text" value={newProv.label} onChange={(e) => setNewProv({ ...newProv, label: e.target.value })} placeholder="Groq" />
          </div>
          <div>
            <label>Base URL</label>
            <input type="text" value={newProv.baseUrl} onChange={(e) => setNewProv({ ...newProv, baseUrl: e.target.value })} placeholder="https://api.groq.com/openai/v1" />
          </div>
          <div>
            <label>Chat model</label>
            <input type="text" value={newProv.model} onChange={(e) => setNewProv({ ...newProv, model: e.target.value })} placeholder="llama-3.3-70b-versatile" />
          </div>
          <div>
            <label>API key</label>
            <input type="password" value={newProv.apiKey} onChange={(e) => setNewProv({ ...newProv, apiKey: e.target.value })} />
          </div>
          <div>
            <label>Embedding model (optional)</label>
            <input type="text" value={newProv.embeddingModel} onChange={(e) => setNewProv({ ...newProv, embeddingModel: e.target.value })} placeholder="text-embedding-3-small" />
          </div>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <label style={{ margin: 0 }}>
            <input type="checkbox" checked={newProv.isDefault} onChange={(e) => setNewProv({ ...newProv, isDefault: e.target.checked })} /> Make default
          </label>
          <button className="btn" onClick={addProvider}>Add provider</button>
        </div>
      </div>

      <h2>FAQ (Question Storm)</h2>
      <p className="sub">Reviewed Q&amp;A pairs answered instantly at L1 — free, deterministic, cannot hallucinate. Generate drafts from your knowledge with the LLM, then review.</p>
      <div className="card">
        <div className="row">
          <button className="btn accent" onClick={() => addStorm(false)}>Generate {stormCount} drafts with LLM</button>
          <input type="number" min="1" max="20" value={stormCount} onChange={(e) => setStormCount(e.target.value)} style={{ width: 80 }} />
        </div>
        <label>Manual entry: question</label>
        <input type="text" value={stormEntry.question} onChange={(e) => setStormEntry({ ...stormEntry, question: e.target.value })} />
        <label>Answer</label>
        <textarea rows={2} value={stormEntry.answer} onChange={(e) => setStormEntry({ ...stormEntry, answer: e.target.value })} />
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn" onClick={() => addStorm(true)} disabled={!stormEntry.question || !stormEntry.answer}>Add entry</button>
        </div>
        {storm && storm.length > 0 && (
          <table style={{ marginTop: 12 }}>
            <thead><tr><th>Question</th><th>Answer</th><th>Origin</th><th></th></tr></thead>
            <tbody>
              {storm.map((s) => (
                <tr key={s.id}>
                  <td>{s.question}</td>
                  <td>{String(s.answer).slice(0, 120)}</td>
                  <td><span className="pill">{s.origin}</span></td>
                  <td><button className="btn sm danger" onClick={() => deleteStorm(s.id)}>Delete</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
