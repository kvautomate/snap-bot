import React, { useEffect, useState } from 'react';
import { rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Data tools: database connections (Postgres, MySQL, MongoDB, D1, Supabase,
// REST, sheets, stores), connection tests, named queries with parameter tests,
// and the NL→SQL schema allow-list per connection.
export default function DataTools({ wsId, deploymentId, dep, bot }) {
  const botId = dep.deployment.resources.botId;
  const [data, setData] = useState(null);
  const [form, setForm] = useState({ type: 'postgres', label: '', config: {} });
  const [testOut, setTestOut] = useState(null);
  const [nqForm, setNqForm] = useState({ connectionId: '', name: '', description: '', sql: '', parameters: '' });
  const [testRows, setTestRows] = useState(null);
  const toast = useToastPush();

  const load = async () => {
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/connections`);
      setData(j);
    } catch (e) { toast(e.message, 'err'); }
  };
  useEffect(() => { load(); }, [deploymentId]);

  async function addConnection() {
    if (!form.label.trim()) return toast('Give the connection a label.', 'err');
    try {
      await rapi(wsId, deploymentId, `bots/${botId}/connections`, { body: form });
      toast('Connection saved.');
      setForm({ type: 'postgres', label: '', config: {} });
      load();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function testConn(id) {
    try {
      const j = await rapi(wsId, deploymentId, `connections/${id}/test`, { method: 'POST', body: {} });
      setTestOut({ id, ...j });
      load();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function deleteConn(id) {
    if (!confirm('Delete this connection and its named queries?')) return;
    await rapi(wsId, deploymentId, `connections/${id}`, { method: 'DELETE' });
    load();
  }

  async function addNamedQuery() {
    try {
      const parameters = (nqForm.parameters || '').split(',').map((s) => s.trim()).filter(Boolean);
      await rapi(wsId, deploymentId, `bots/${botId}/named-queries`, {
        body: { ...nqForm, parameters },
      });
      toast('Named query saved — the AI can now call it.');
      setNqForm({ connectionId: '', name: '', description: '', sql: '', parameters: '' });
      load();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function testNq(id) {
    try {
      const j = await rapi(wsId, deploymentId, `named-queries/${id}/test`, { method: 'POST', body: { args: '{}' } });
      setTestRows({ id, ...j });
    } catch (e) { toast(e.message, 'err'); }
  }

  async function deleteNq(id) {
    await rapi(wsId, deploymentId, `named-queries/${id}`, { method: 'DELETE' });
    load();
  }

  if (!data) return <p className="sub">Loading data tools…</p>;
  const fieldsFor = data.types && data.types[form.type] ? data.types[form.type].fields : [];

  return (
    <>
      <h2>Database connections</h2>
      <p className="sub">Connections power two things: keyword-routed live-data lookups and the AI's tool calls. SQL connections use a schema allow-list and a guarded read-only SELECT (plan §4.6) — always provision a least-privilege read-only role.</p>

      {data.connections.length > 0 && (
        <div className="card tablewrap">
          <table>
            <thead><tr><th>Connection</th><th>Type</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {data.connections.map((c) => (
                <tr key={c.id}>
                  <td><b>{c.label}</b></td>
                  <td className="pill">{c.type}</td>
                  <td>
                    <span className={'pill ' + (c.last_status === 'ok' ? 'ok' : c.last_status ? 'err' : '')}>{c.last_status || 'untested'}</span>
                    {testOut && testOut.id === c.id && <span className="sub"> {testOut.detail || testOut.error || ''}</span>}
                  </td>
                  <td>
                    <button className="btn sm secondary" onClick={() => testConn(c.id)}>Test</button>{' '}
                    <button className="btn sm danger" onClick={() => deleteConn(c.id)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <b>Add connection</b>
        <div className="row">
          <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            {data.types && Object.entries(data.types).map(([t, s]) => <option key={t} value={t}>{s.label}</option>)}
          </select>
          <input type="text" placeholder="Label (e.g. Main store DB)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} style={{ flex: 1, minWidth: 180 }} />
        </div>
        {data.types && data.types[form.type] && <p className="sub">{data.types[form.type].help}</p>}
        {fieldsFor.map(([key, label, type, required]) => (
          <div key={key}>
            <label>{label}{required ? ' *' : ''}</label>
            <input type={type === 'password' ? 'password' : 'text'} value={form.config[key] || ''}
              onChange={(e) => setForm({ ...form, config: { ...form.config, [key]: e.target.value } })} />
          </div>
        ))}
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn" onClick={addConnection}>Save connection</button>
        </div>
      </div>

      <h2>Named queries (tools for the AI)</h2>
      <p className="sub">Write a tested, parameterized SQL query and describe it — the AI calls it by name during conversations (function calling). This is the safe default mode; guardrails reject any write.</p>
      <div className="card">
        <div className="row">
          <select value={nqForm.connectionId} onChange={(e) => setNqForm({ ...nqForm, connectionId: e.target.value })}>
            <option value="">(choose connection)</option>
            {data.connections.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select>
          <input type="text" placeholder="Tool name (e.g. get_price)" value={nqForm.name} onChange={(e) => setNqForm({ ...nqForm, name: e.target.value })} style={{ flex: 1, minWidth: 160 }} />
        </div>
        <label>Description for the AI (when to use it)</label>
        <input type="text" value={nqForm.description} onChange={(e) => setNqForm({ ...nqForm, description: e.target.value })} placeholder="Returns the current price for a product name" />
        <label>SQL (SELECT only; use ? for parameters)</label>
        <textarea rows={3} className="mono" value={nqForm.sql} onChange={(e) => setNqForm({ ...nqForm, sql: e.target.value })} placeholder="SELECT name, price FROM products WHERE name LIKE ? LIMIT 5" />
        <label>Parameter names (comma-separated)</label>
        <input type="text" value={nqForm.parameters} onChange={(e) => setNqForm({ ...nqForm, parameters: e.target.value })} placeholder="product" />
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn" onClick={addNamedQuery} disabled={!nqForm.connectionId || !nqForm.name || !nqForm.sql}>Save named query</button>
        </div>
      </div>

      {data.namedQueries.length > 0 && (
        <div className="card tablewrap">
          <table>
            <thead><tr><th>Tool name</th><th>Description</th><th>SQL</th><th></th></tr></thead>
            <tbody>
              {data.namedQueries.map((q) => (
                <tr key={q.id}>
                  <td className="mono"><b>{q.name}</b></td>
                  <td>{q.description}</td>
                  <td className="mono" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>{q.sql_text}</td>
                  <td>
                    <button className="btn sm secondary" onClick={() => testNq(q.id)}>Run</button>{' '}
                    <button className="btn sm danger" onClick={() => deleteNq(q.id)}>Delete</button>
                    {testRows && testRows.id === q.id && (
                      <div className="mono" style={{ marginTop: 6 }}>
                        {testRows.ok ? JSON.stringify(testRows.rows).slice(0, 400) : ('Error: ' + testRows.error)}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
