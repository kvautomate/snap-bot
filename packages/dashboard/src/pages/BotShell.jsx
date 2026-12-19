import React, { useEffect, useState } from 'react';
import { api, rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';
import Knowledge from './Knowledge.jsx';
import FlowBuilder from './FlowBuilder.jsx';
import Channels from './Channels.jsx';
import DataTools from './DataTools.jsx';
import Deploy from './Deploy.jsx';
import Analytics from './Analytics.jsx';
import BotSettings from './BotSettings.jsx';

// Loads the deployment + runtime bot once, shares across tabs.
export default function BotShell({ wsId, deploymentId, tab }) {
  const [dep, setDep] = useState(null);
  const [bot, setBot] = useState(null);
  const [error, setError] = useState(null);
  const toast = useToastPush();

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const j = await api(`/api/workspaces/${wsId}/deployments/${deploymentId}`);
        if (!live) return;
        setDep(j);
        if (j.deployment.runtime_url) {
          try {
            const b = await rapi(wsId, deploymentId, 'bots/' + j.deployment.resources.botId);
            if (live) setBot(b.bot);
          } catch (e) {
            if (live && e.status !== 409) toast('Runtime not reachable yet: ' + e.message, 'err');
          }
        }
      } catch (e) {
        if (live) setError(e.message);
      }
    })();
    return () => { live = false; };
  }, [wsId, deploymentId]);

  if (error) return <p className="sub">Error: {error}</p>;
  if (!dep) return <p className="sub">Loading bot…</p>;

  const deployed = !!dep.deployment.runtime_url;
  const common = { wsId, deploymentId, dep, bot, reloadBot: async () => {
    try {
      const b = await rapi(wsId, deploymentId, 'bots/' + dep.deployment.resources.botId);
      setBot(b.bot);
    } catch { /* keep old */ }
  } };

  return (
    <>
      <h1>{dep.deployment.name}</h1>
      <p className="sub">
        <span className={'pill ' + (dep.deployment.status === 'live' ? 'ok' : 'warn')}>{dep.deployment.status}</span>{' '}
        {deployed
          ? <>runtime: <span className="mono">{dep.deployment.runtime_url}</span></>
          : <>not deployed yet — finish setup on the <a href={`#/bot/${deploymentId}/deploy`}>Deploy</a> tab</>}
      </p>
      {!deployed && tab !== 'deploy' && (
        <div className="card" style={{ borderLeft: '4px solid var(--warn)' }}>
          <b>Deploy first.</b> Knowledge, flows and channels are configured on the runtime, which exists after the first deployment.
          <div style={{ marginTop: 10 }}>
            <a className="btn accent" href={`#/bot/${deploymentId}/deploy`}>Go to Deploy</a>
          </div>
        </div>
      )}
      {deployed && (
        <>
          {tab === 'knowledge' && <Knowledge {...common} />}
          {tab === 'flow' && <FlowBuilder {...common} />}
          {tab === 'channels' && <Channels {...common} />}
          {tab === 'data' && <DataTools {...common} />}
          {tab === 'deploy' && <Deploy {...common} />}
          {tab === 'analytics' && <Analytics {...common} />}
          {tab === 'settings' && <BotSettings {...common} />}
        </>
      )}
      {!deployed && tab === 'deploy' && <Deploy {...common} />}
    </>
  );
}
