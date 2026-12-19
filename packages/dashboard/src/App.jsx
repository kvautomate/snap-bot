import React, { useEffect, useState } from 'react';
import Auth from './Auth.jsx';
import { useSession, useRoute, navigate, ToastCtx, useToast, useToastPush } from './hooks.jsx';
import Bots from './pages/Bots.jsx';
import BotShell from './pages/BotShell.jsx';
import { api } from './api.js';

function Topbar({ session, wsId, onWs }) {
  const toast = useToastPush();
  const ws = session.workspaces.find((w) => w.id === wsId);
  return (
    <div className="topbar">
      <span className="logo">SNAP<span style={{ color: 'var(--accent)' }}>v2</span></span>
      {session.workspaces.length > 0 && (
        <select value={wsId || ''} onChange={(e) => { onWs(e.target.value); navigate('/bots'); }}>
          {session.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}{w.role ? ' · ' + w.role : ''}</option>)}
        </select>
      )}
      {ws && <span className="ws">join code: <b>{ws.join_code}</b></span>}
      <span className="spacer" />
      <span className="ws">{session.user && session.user.email}</span>
      <button onClick={async () => { await api('/api/auth/logout', { method: 'POST', body: {} }); location.reload(); }}>Sign out</button>
    </div>
  );
}

export default function App() {
  const session = useSession();
  const route = useRoute();
  const [wsId, setWsId] = useState(null);
  const [toast, toastView] = useToast();

  React.useEffect(() => {
    if (!wsId && session.workspaces.length) setWsId(session.workspaces[0].id);
  }, [session.workspaces, wsId]);

  if (session.loading) return <div className="authwrap"><p>Loading…</p></div>;
  if (!session.user) return <Auth onAuthed={() => session.refresh()} />;

  const segs = route.split('/').filter(Boolean);
  let page = null;
  // routes: /bots · /bot/:deploymentId/:botId/:tab · /bot/:deploymentId/:tab (auto-first bot)
  const TABS = ['knowledge', 'flow', 'channels', 'data', 'deploy', 'analytics', 'settings'];
  let depId = null, botId = null, tab = 'knowledge';
  if (segs[0] === 'bot' && segs[1]) {
    depId = segs[1];
    if (segs.length >= 4) { botId = segs[2]; tab = segs[3] || 'knowledge'; }
    else if (segs[2] && TABS.includes(segs[2])) { tab = segs[2]; }
    else if (segs[2]) { botId = segs[2]; tab = segs[3] || 'knowledge'; }
  }
  if (segs[0] === 'bots' || segs.length === 0) {
    page = <Bots wsId={wsId} />;
  } else if (depId) {
    page = <BotShell wsId={wsId} deploymentId={depId} botId={botId} tab={tab} />;
  } else {
    page = <Bots wsId={wsId} />;
  }

  const inBot = segs[0] === 'bot' && segs[1];
  const tabBase = inBot ? (botId ? `#/bot/${depId}/${botId}` : `#/bot/${depId}`) : null;
  return (
    <ToastCtx.Provider value={toast}>
      <Topbar session={session} wsId={wsId} onWs={setWsId} />
      <div className="layout">
        <nav className="sidebar">
          <a href="#/bots" className={!inBot ? 'active' : ''}>My bots</a>
          {inBot && [
            ['knowledge', 'Knowledge'], ['flow', 'Flow builder'], ['channels', 'Channels'],
            ['data', 'Data tools'], ['deploy', 'Deploy'], ['analytics', 'Analytics'], ['settings', 'Settings'],
          ].map(([t, label]) => (
            <a key={t} href={`${tabBase}/${t}`} className={tab === t ? 'active' : ''}>{label}</a>
          ))}
        </nav>
        <main className="main">{page}</main>
      </div>
      {toastView}
    </ToastCtx.Provider>
  );
}
