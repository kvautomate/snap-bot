import React, { useState } from 'react';
import { api } from './api.js';
import { useToastPush } from './hooks.jsx';

export default function Auth({ onAuthed }) {
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToastPush();

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const j = await api('/api/auth/' + mode, { body: mode === 'login' ? { email, password } : { email, password, name } });
      onAuthed(j);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="authwrap">
      <form className="authcard" onSubmit={submit}>
        <h1>SNAP<span style={{ color: 'var(--accent)' }}>v2</span></h1>
        <p className="sub">Build, connect and deploy chatbots to any Cloudflare account.</p>
        <div className="tabs">
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>Sign in</button>
          <button type="button" className={mode === 'signup' ? 'active' : ''} onClick={() => setMode('signup')}>Create account</button>
        </div>
        {mode === 'signup' && (
          <>
            <label>Your name</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Alex" />
          </>
        )}
        <label>Email</label>
        <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        <label>Password</label>
        <input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" />
        <div style={{ marginTop: 14 }}>
          <button className="btn" style={{ width: '100%' }} disabled={busy}>
            {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </div>
      </form>
    </div>
  );
}
