import React, { useEffect, useState } from 'react';
import { rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';

const WEBHOOKS = {
  whatsapp: { title: 'WhatsApp (Meta Cloud API)', fields: [
    ['wa_verify_token', 'Verify token (any string — paste it in Meta)', 'text'],
    ['wa_token', 'Permanent access token', 'password'],
    ['wa_app_secret', 'Meta app secret (required — verifies every delivery)', 'password'],
  ], verify: 'GET' },
  telegram: { title: 'Telegram', fields: [
    ['tg_token', 'Bot token (from @BotFather)', 'password'],
    ['tg_secret', 'Webhook secret token (set via setWebhook secret_token)', 'text'],
  ] },
  slack: { title: 'Slack', fields: [
    ['slack_signing_secret', 'Signing secret (App credentials)', 'password'],
    ['slack_token', 'Bot user OAuth token (xoxb-…)', 'password'],
  ] },
  discord: { title: 'Discord', fields: [
    ['dc_public_key', 'Interactions public key (Developer portal)', 'text'],
  ] },
  messenger: { title: 'Messenger / Instagram', fields: [
    ['ms_verify_token', 'Verify token', 'text'],
    ['ms_page_token', 'Page access token', 'password'],
    ['ms_app_secret', 'Meta app secret', 'password'],
  ] },
};

export default function Channels({ wsId, deploymentId, dep, bot }) {
  const [state, setState] = useState(null);
  const [forms, setForms] = useState({});
  const toast = useToastPush();

  const load = async () => {
    try {
      const j = await rapi(wsId, deploymentId, 'channels');
      setState(j);
    } catch (e) { toast(e.message, 'err'); }
  };
  useEffect(() => { load(); }, [deploymentId]);

  function set(channel, key, value) {
    setForms((f) => ({ ...f, [channel]: { ...(f[channel] || {}), [key]: value } }));
  }

  async function saveChannel(channel, extra = {}) {
    try {
      if (channel === '_email') {
        await rapi(wsId, deploymentId, 'email', { body: { resendApiKey: (forms._email || {}).resendApiKey } });
        toast('Resend key saved.');
        setForms((f) => ({ ...f, _email: {} }));
        load();
        return;
      }
      await rapi(wsId, deploymentId, 'channels', { body: { channel, ...forms[channel], ...extra } });
      toast(channel + ' saved.');
      setForms((f) => ({ ...f, [channel]: {} }));
      load();
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  async function setBotId(channel, botId) {
    try {
      await rapi(wsId, deploymentId, 'channels', { body: { channel, botId } });
      toast(channel + ' now answers with ' + botId.slice(0, 8) + '…');
      load();
    } catch (e) { toast(e.message, 'err'); }
  }

  if (!state) return <p className="sub">Loading channels…</p>;

  return (
    <>
      <h2>Channels</h2>
      <p className="sub">Signature verification is mandatory: a channel stays inactive until its secrets are saved, so forged messages can never reach the bot. Every webhook URL below is paste-ready.</p>
      {state.bots && state.bots.length > 1 && (
        <div className="card">
          <b>Which bot answers each channel?</b>
          <div className="grid2" style={{ marginTop: 8 }}>
            {['telegram', 'slack', 'discord', 'messenger'].map((c) => (
              <div key={c}>
                <label>{c}</label>
                <select value={(state[c] && state[c].botId) || ''} onChange={(e) => setBotId(c, e.target.value)}>
                  <option value="">(first bot)</option>
                  {state.bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
      )}
      {Object.entries(WEBHOOKS).map(([channel, spec]) => {
        const s = state[channel];
        const configured = s && (s.tokenSet || s.signingSet || s.publicKeySet || s.appSecretSet || s.verifyTokenSet);
        return (
          <div className="card" key={channel}>
            <div className="row">
              <b>{spec.title}</b>
              <span className={'pill ' + (configured ? 'ok' : 'warn')}>{configured ? 'configured' : 'inactive'}</span>
            </div>
            {s && s.webhookUrl && <div className="mono" style={{ margin: '8px 0' }}>{s.webhookUrl}</div>}
            {spec.fields.map(([key, label, type]) => (
              <div key={key}>
                <label>{label} {(s && s[key.replace('wa_', '').replace('tg_', '').replace('slack_', '').replace('dc_', '').replace('ms_', '') + 'Set']) ? <span className="pill ok">saved</span> : null}</label>
                <input type={type} value={(forms[channel] && forms[channel][key]) || ''} onChange={(e) => set(channel, key, e.target.value)} placeholder={type === 'password' ? '•••••••• (leave empty to keep)' : ''} />
              </div>
            ))}
            <div className="row" style={{ marginTop: 8 }}>
              <button className="btn sm" onClick={() => saveChannel(channel)}>Save secrets</button>
            </div>
          </div>
        );
      })}
      <div className="card">
        <b>Email notifications (Resend)</b>
        {state.email && <span className="pill ok" style={{ marginLeft: 8 }}>key saved</span>}
        <label>Resend API key</label>
        <input type="password" value={(forms._email && forms._email.resendApiKey) || ''} onChange={(e) => setForms((f) => ({ ...f, _email: { resendApiKey: e.target.value } }))} placeholder="re_…" />
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn sm" onClick={() => saveChannel('_email')}>Save key</button>
        </div>
      </div>
    </>
  );
}
