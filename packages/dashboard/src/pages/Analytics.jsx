import React, { useEffect, useState } from 'react';
import { api, rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Analytics: usage charts (control-plane rollups), conversations, unknown
// questions (learning loop), leads and the benchmark runner.
export default function Analytics({ wsId, deploymentId, dep, bot }) {
  const botId = dep.deployment.resources.botId;
  const [usage, setUsage] = useState(null);
  const [convs, setConvs] = useState([]);
  const [msgs, setMsgs] = useState(null);
  const [unknown, setUnknown] = useState([]);
  const [draft, setDraft] = useState({});
  const [leads, setLeads] = useState([]);
  const [bench, setBench] = useState(null);
  const [busy, setBusy] = useState(false);
  const toast = useToastPush();

  useEffect(() => {
    (async () => {
      try {
        const u = await api(`/api/workspaces/${wsId}/usage`);
        setUsage(u.byDay || []);
      } catch { /* usage is optional */ }
      try {
        const c = await rapi(wsId, deploymentId, `bots/${botId}/conversations`);
        setConvs(c.conversations || []);
      } catch { /* runtime not reachable */ }
      try {
        const u = await rapi(wsId, deploymentId, `bots/${botId}/unknown`);
        setUnknown(u.questions || []);
      } catch { /* ignore */ }
      try {
        const l = await rapi(wsId, deploymentId, `bots/${botId}/leads`);
        setLeads(l.leads || []);
      } catch { /* ignore */ }
    })();
  }, [deploymentId]);

  async function openConv(c) {
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/messages?conversationId=${c.id}`);
      setMsgs(j.messages || []);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function draftAnswer(q) {
    try {
      const j = await rapi(wsId, deploymentId, 'storm/draft', { body: { botId, question: q.content } });
      setDraft((d) => ({ ...d, [q.id]: j.answer }));
    } catch (e) { toast(e.message, 'err'); }
  }

  async function promote(q) {
    try {
      await rapi(wsId, deploymentId, 'storm/promote', { body: { botId, messageId: q.id, answer: draft[q.id] } });
      toast('Promoted to FAQ.');
      setUnknown((u) => u.filter((x) => x.id !== q.id));
    } catch (e) { toast(e.message, 'err'); }
  }

  async function runBenchmark() {
    setBusy(true);
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/benchmark`, { method: 'POST', body: {} });
      setBench(j);
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  }

  const maxChats = Math.max(1, ...(usage || []).map((u) => u.chats || 0));

  return (
    <>
      <h2>Usage</h2>
      <div className="card">
        {usage && usage.length ? (
          <>
            <div className="chartbars">
              {usage.slice(0, 14).reverse().map((u) => (
                <div key={u.day} className="cbar" style={{ height: Math.round(((u.chats || 0) / maxChats) * 100) + '%' }} title={`${u.day}: ${u.chats} chats, ${u.llm_calls} LLM, ${u.tool_calls} tools, ${u.leads} leads`}>
                  <span>{u.day.slice(5)}</span>
                </div>
              ))}
            </div>
            <table>
              <thead><tr><th>Day</th><th>Chats</th><th>LLM calls</th><th>Tool calls</th><th>Files</th><th>Leads</th></tr></thead>
              <tbody>
                {usage.slice(0, 7).map((u) => (
                  <tr key={u.day}><td>{u.day}</td><td>{u.chats}</td><td>{u.llm_calls}</td><td>{u.tool_calls}</td><td>{u.files}</td><td>{u.leads}</td></tr>
                ))}
              </tbody>
            </table>
          </>
        ) : <p className="sub">No usage recorded yet — the control plane collects daily rollups from every deployed runtime.</p>}
      </div>

      <h2>Conversations</h2>
      <div className="card">
        {convs.length === 0 ? <p className="sub">No conversations yet.</p> : (
          <table>
            <thead><tr><th>Session</th><th>Channel</th><th>Started</th><th></th></tr></thead>
            <tbody>
              {convs.slice(0, 30).map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.session_id.slice(0, 20)}</td>
                  <td><span className="pill">{c.channel}</span></td>
                  <td>{(c.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                  <td><button className="btn sm secondary" onClick={() => openConv(c)}>View</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {msgs && (
          <div style={{ marginTop: 10 }}>
            <b>Conversation</b>
            {msgs.map((m) => (
              <div key={m.id} className="logstep">
                <span className="pill">{m.role}</span>
                <span>{m.role === 'assistant' ? `${m.content}  ·  [${m.layer}]` : m.content}</span>
              </div>
            ))}
            <button className="btn sm secondary" style={{ marginTop: 6 }} onClick={() => setMsgs(null)}>Close</button>
          </div>
        )}
      </div>

      <h2>Unknown questions (learning loop)</h2>
      <p className="sub">Questions the bot had to hand off on. Draft an answer with the LLM and promote it to a permanent FAQ entry — the bot answers it instantly and free next time.</p>
      <div className="card">
        {unknown.length === 0 ? <p className="sub">Nothing unanswered — nice.</p> : unknown.map((q) => (
          <div key={q.id} style={{ borderBottom: '1px dashed #eee', paddingBottom: 10, marginBottom: 10 }}>
            <b>{q.content}</b> <span className="pill">{q.channel}</span>
            <div className="row" style={{ marginTop: 6 }}>
              <button className="btn sm secondary" onClick={() => draftAnswer(q)}>Draft with LLM</button>
            </div>
            {draft[q.id] !== undefined && (
              <>
                <textarea rows={2} value={draft[q.id]} onChange={(e) => setDraft((d) => ({ ...d, [q.id]: e.target.value }))} />
                <div className="row" style={{ marginTop: 6 }}>
                  <button className="btn sm" onClick={() => promote(q)}>Promote to FAQ</button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>

      <h2>Leads</h2>
      <div className="card tablewrap">
        {leads.length === 0 ? <p className="sub">No leads captured yet.</p> : (
          <table>
            <thead><tr><th>When</th><th>Name</th><th>Email</th><th>Phone</th><th>Question</th></tr></thead>
            <tbody>
              {leads.map((l) => (
                <tr key={l.id}>
                  <td>{(l.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                  <td>{l.name || '—'}</td>
                  <td>{l.email || '—'}</td>
                  <td>{l.phone || '—'}</td>
                  <td>{l.question || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {leads.length > 0 && (
          <a className="btn sm secondary" style={{ marginTop: 8 }} href={`/api/workspaces/${wsId}/deployments/${deploymentId}/runtime/bots/${botId}/leads/export`}>Export CSV</a>
        )}
      </div>

      <h2>Benchmark</h2>
      <p className="sub">The v1 25-question protocol: paraphrases, multi-part questions and out-of-scope traps. Pass bar: ≥80% correct in-scope, 100% refusal on traps.</p>
      <div className="card">
        <button className="btn" onClick={runBenchmark} disabled={busy}>{busy ? 'Running 25 questions…' : 'Run benchmark'}</button>
        {bench && (
          <>
            <div className="kv" style={{ marginTop: 10 }}>
              <b>In-scope</b><span>{bench.summary.inScope}</span>
              <b>Refusals</b><span>{bench.summary.refusals}</span>
            </div>
            <table style={{ marginTop: 10 }}>
              <thead><tr><th>Question</th><th>Expect</th><th>Layer</th><th>Result</th></tr></thead>
              <tbody>
                {bench.results.map((r, i) => (
                  <tr key={i}>
                    <td>{r.q.slice(0, 60)}</td>
                    <td>{r.expect}</td>
                    <td>{r.layer}</td>
                    <td><span className={'pill ' + (r.correct ? 'ok' : 'err')}>{r.correct ? '✓' : '✗'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </>
  );
}
