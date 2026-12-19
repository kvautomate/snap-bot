import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Deploy tab: paste a client's scoped API token, run the deployment, watch the
// log, copy the embed snippet + webhook URLs, redeploy or uninstall.
export default function Deploy({ wsId, deploymentId, dep }) {
  const d = dep.deployment;
  const [token, setToken] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState(null);
  const toast = useToastPush();

  useEffect(() => { setResult(null); setHealth(null); }, [deploymentId]);

  async function deploy() {
    setBusy(true);
    setResult(null);
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments/${deploymentId}/deploy`, { body: { token } });
      setResult(j);
      if (j.ok) {
        toast('Deployed! Runtime: ' + j.runtimeUrl);
        setToken('');
        setTimeout(() => location.reload(), 800);
      } else {
        toast(j.error, 'err');
      }
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  async function redeploy() {
    setBusy(true);
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments/${deploymentId}/redeploy`, { method: 'POST', body: {} });
      toast(j.ok ? 'Redeployed (updated runtime code).' : j.error, j.ok ? 'ok' : 'err');
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  }

  async function checkHealth() {
    try {
      const j = await api(`/api/workspaces/${wsId}/deployments/${deploymentId}/health`, { method: 'POST', body: {} });
      setHealth(j);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function uninstall(purge) {
    const msg = purge
      ? 'UNINSTALL AND DELETE ALL CLIENT DATA (D1, R2, Vectorize)? This cannot be undone.'
      : 'Remove the runtime Worker (client data is kept)?';
    if (!confirm(msg)) return;
    try {
      await api(`/api/workspaces/${wsId}/deployments/${deploymentId}`, { method: 'DELETE', body: { purge } });
      toast(purge ? 'Uninstalled and purged.' : 'Runtime removed; data kept.');
      setTimeout(() => { location.hash = '#/bots'; location.reload(); }, 600);
    } catch (e) { toast(e.message, 'err'); }
  }

  return (
    <>
      <h2>Deploy</h2>
      <p className="sub">Paste an API token from the target Cloudflare account (yours for trials, the client's for production — the client creates it in their dashboard: My Profile → API Tokens → Create Token with the scopes below). The token is encrypted at rest and never displayed again.</p>
      <div className="card">
        <b>Required token scopes</b>
        <p className="sub" style={{ margin: '6px 0' }}>Workers Scripts: Edit · D1: Edit · Workers R2 Storage: Edit · Workers KV Storage: Edit (optional) · Account Settings: Read — no zone permissions needed.</p>
        {!d.runtime_url ? (
          <div className="row">
            <input type="password" style={{ flex: 1, minWidth: 240 }} placeholder="Paste the API token (v1._…)" value={token} onChange={(e) => setToken(e.target.value)} />
            <button className="btn accent" onClick={deploy} disabled={busy || !token.trim()}>{busy ? 'Deploying…' : 'Deploy now'}</button>
          </div>
        ) : (
          <div className="row">
            <button className="btn secondary" onClick={redeploy} disabled={busy}>Redeploy (push latest runtime)</button>
            <button className="btn secondary" onClick={checkHealth}>Health check</button>
            <button className="btn danger" onClick={() => uninstall(false)}>Uninstall</button>
            <button className="btn danger" onClick={() => uninstall(true)}>Uninstall + purge data</button>
          </div>
        )}
        {result && result.log && (
          <div style={{ marginTop: 10 }}>
            {result.log.map((s, i) => (
              <div key={i} className="logstep">
                <span className={'pill ' + (s.ok ? 'ok' : 'warn')}>{s.step}</span>
                <span>{s.detail}</span>
              </div>
            ))}
          </div>
        )}
        {health && (
          <div className="mono" style={{ marginTop: 10 }}>{JSON.stringify(health.detail)}</div>
        )}
      </div>

      {dep.embed && (
        <>
          <h2>Embed &amp; webhooks</h2>
          <div className="card">
            <b>Website widget</b>
            <div className="mono" style={{ margin: '8px 0' }}>{dep.embed.script}</div>
            <b>Chat page</b>
            <div className="mono" style={{ margin: '8px 0' }}>{dep.embed.chatPage}</div>
            <b>Channel webhook URLs</b>
            <div className="mono" style={{ margin: '8px 0' }}>
              {Object.entries(dep.embed.webhooks).map(([k, v]) => <div key={k}><b>{k}</b>: {v}</div>)}
            </div>
          </div>
        </>
      )}
    </>
  );
}
