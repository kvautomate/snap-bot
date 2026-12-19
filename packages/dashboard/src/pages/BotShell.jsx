import React, { useEffect, useState } from 'react';
import { api, rapi, navigate } from '../api.js';
import { useToastPush } from '../hooks.jsx';
import Knowledge from './Knowledge.jsx';
import FlowBuilder from './FlowBuilder.jsx';
import Channels from './Channels.jsx';
import DataTools from './DataTools.jsx';
import Deploy from './Deploy.jsx';
import Analytics from './Analytics.jsx';
import BotSettings from './BotSettings.jsx';

// Loads the deployment + the selected runtime bot once, shares across tabs.
// URL shapes: #/bot/:deploymentId/:botId/:tab — or #/bot/:deploymentId/:tab
// (no bot id → the first bot in the runtime is picked and the URL is rewritten).
export default function BotShell({ wsId, deploymentId, botId, tab }) {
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
        if (!j.deployment.runtime_url) return;
        let id = botId;
        if (!id) {
          const l = await rapi(wsId, deploymentId, 'bots');
          if (!live) return;
          id = (l.bots && l.bots[0] && l.bots[0].id) || null;
          if (!id) { setError('No bots yet — go to My bots and create one.'); return; }
          navigate('/bot/' + deploymentId + '/' + id + '/' + (tab || 'knowledge'));
        }
        try {
          const b = await rapi(wsId, deploymentId, 'bots/' + id);
          if (live) setBot(b.bot);
        } catch (e) {
          if (live && e.status !== 409) setError('Runtime not reachable: ' + e.message);
        }
      } catch (e) {
        if (live) setError(e.message);
      }
    })();
    return () => { live = false; };
  }, [wsId, deploymentId, botId]);

  if (error) return <p className="sub">{error}</p>;
  if (!dep) return <p className="sub">Loading bot…</p>;
  if (!dep.deployment.runtime_url) return (
    <p className="sub">This deployment has no runtime yet — use the <a href={`#/bot/${deploymentId}/deploy`}>Deploy</a> tab to provision one. Your main runtime is already live, so you normally never need this.</p>
  );
  if (!bot) return <p className="sub">Loading bot…</p>;

  const common = { wsId, deploymentId, dep, bot, reloadBot: async () => {
    try {
      const b = await rapi(wsId, deploymentId, 'bots/' + bot.id);
      setBot(b.bot);
    } catch { /* keep old */ }
  } };

  return (
    <>
      <h1>{bot.name || dep.deployment.name}</h1>
      <p className="sub">
        <span className={'pill ' + (bot.active ? 'ok' : 'warn')}>{bot.active ? 'active' : 'paused'}</span>{' '}
        runtime: <span className="mono">{dep.deployment.runtime_url}</span>
      </p>
      <>
        {tab === 'knowledge' && <Knowledge {...common} />}
        {tab === 'flow' && <FlowBuilder {...common} />}
        {tab === 'channels' && <Channels {...common} />}
        {tab === 'data' && <DataTools {...common} />}
        {tab === 'deploy' && <Deploy {...common} />}
        {tab === 'analytics' && <Analytics {...common} />}
        {tab === 'settings' && <BotSettings {...common} />}
      </>
    </>
  );
}
