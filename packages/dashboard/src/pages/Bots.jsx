import React, { useEffect, useState } from 'react';
import { api, rapi, navigate } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// My bots = the actual chatbots living inside the linked SNAP runtime.
// Creating a bot is instant (a row in the runtime database) — no Cloudflare
// token needed. The Deploy tab is only for giving a bot its own runtime.
export default function Bots({ wsId }) {
  const [dep, setDep] = useState(null);
  const [bots, setBots] = useState(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const toast = useToastPush();

  const load = async () => {
    if (!wsId) return;
    setErr(null);
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments`);
      const live = (j.deployments || []).find((d) => d.runtime_url);
      setDep(live || null);
      if (!live) { setBots([]); return; }
      try {
        const r = await rapi(wsId, live.id, 'bots');
        setBots(r.bots || []);
      } catch (e) {
        setErr('Runtime not reachable: ' + e.message);
        setBots([]);
      }
    } catch (e) {
      toast(e.message, 'err');
      setBots([]);
    }
  };
  useEffect(() => { load(); }, [wsId]);

  async function create() {
    if (!name.trim() || !dep) return;
    setBusy(true);
    try {
      const j = await rapi(wsId, dep.id, 'bots', { body: { name: name.trim() } });
      toast('Bot created — add knowledge next.', 'ok');
      navigate('/bot/' + dep.id + '/' + j.id + '/knowledge');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id, botName) {
    if (!confirm('Delete "' + botName + '"? Its knowledge, chats and leads are removed too. This cannot be undone.')) return;
    try {
      await rapi(wsId, dep.id, 'bots/' + id, { method: 'DELETE' });
      toast('Bot deleted.', 'ok');
      load();
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  if (bots === null) return <p className="sub">Loading bots…</p>;

  return (
    <>
      <h1>My bots</h1>
      <p className="sub">
        Your chatbots live in your SNAP runtime{dep ? <> (<span className="mono">{dep.runtime_url}</span>)</> : null}.
        Create a bot, upload knowledge, and it answers immediately — on the chat page and via the widget.
      </p>
      {dep && (
        <div className="card">
          <div className="row">
            <input type="text" placeholder="New bot name (e.g. Bakery support)" value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1, minWidth: 220 }} onKeyDown={(e) => { if (e.key === 'Enter') create(); }} />
            <button className="btn accent" disabled={busy || !name.trim()} onClick={create}>{busy ? 'Creating…' : 'Create bot'}</button>
          </div>
        </div>
      )}
      {err && <div className="card" style={{ borderLeft: '4px solid var(--warn)' }}><b>{err}</b></div>}
      {!dep && !err && <p className="sub">No live runtime found in this workspace — deploy one from a bot's Deploy tab first.</p>}
      {bots.length === 0 && dep && !err ? (
        <p className="sub">No bots yet — name one above and press Create bot. A proven support-bot flow is preloaded, and the chat page works as soon as you add knowledge.</p>
      ) : bots.length > 0 ? (
        <div className="card tablewrap">
          <table>
            <thead><tr><th>Bot</th><th>Status</th><th>Created</th><th style={{ width: 170 }}></th></tr></thead>
            <tbody>
              {bots.map((b) => (
                <tr key={b.id}>
                  <td><b>{b.name}</b></td>
                  <td><span className={'pill ' + (b.active ? 'ok' : 'warn')}>{b.active ? 'active' : 'paused'}</span>{b.hasFlow ? <span className="pill">flow</span> : null}</td>
                  <td>{(b.created_at || '').slice(0, 10)}</td>
                  <td>
                    <a className="btn sm secondary" href={`#/bot/${dep.id}/${b.id}/knowledge`}>Open</a>{' '}
                    <button className="btn sm danger" onClick={() => remove(b.id, b.name)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
