import React, { useEffect, useState } from 'react';
import { api, navigate } from '../api.js';
import { useToastPush } from '../hooks.jsx';

export default function Bots({ wsId }) {
  const [bots, setBots] = useState(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToastPush();

  const load = async () => {
    if (!wsId) return;
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments`);
      setBots(j.deployments || []);
    } catch (e) {
      toast(e.message, 'err');
      setBots([]);
    }
  };
  useEffect(() => { load(); }, [wsId]);

  async function create() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments`, { body: { name } });
      navigate('/bot/' + j.id + '/deploy');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  if (bots === null) return <p className="sub">Loading bots…</p>;

  return (
    <>
      <h1>My bots</h1>
      <p className="sub">Every bot is a self-contained SNAP runtime that deploys into its own Cloudflare account. Configure it here, deploy it anywhere.</p>
      <div className="card">
        <div className="row">
          <input type="text" placeholder="New bot name (e.g. Bakery support)" value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
          <button className="btn" disabled={busy || !name.trim()} onClick={create}>{busy ? 'Creating…' : 'Create bot'}</button>
        </div>
      </div>
      {bots.length === 0 ? (
        <p className="sub">No bots yet — create the first one above. The default flow is the proven Support-bot preset.</p>
      ) : (
        <div className="card tablewrap">
          <table>
            <thead><tr><th>Bot</th><th>Status</th><th>Runtime</th><th>Created</th><th></th></tr></thead>
            <tbody>
              {bots.map((b) => (
                <tr key={b.id}>
                  <td><b>{b.name}</b></td>
                  <td>
                    <span className={'pill ' + (b.status === 'live' ? 'ok' : b.status === 'draft' ? '' : 'warn')}>{b.status}</span>
                    {b.last_health && <span className="pill ok" title={b.health_detail}>health ✓</span>}
                  </td>
                  <td className="mono">{b.runtime_url || '—'}</td>
                  <td>{(b.created_at || '').slice(0, 10)}</td>
                  <td><a className="btn sm secondary" href={`#/bot/${b.id}/knowledge`}>Open</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
