/*!
 * SNAP widget — embeddable chat bubble. Zero dependencies, shadow-DOM isolated.
 *
 * Usage (on any website):
 *   <script src="https://YOUR-WORKER.workers.dev/widget.js" data-bot="BOT_ID" defer></script>
 * Optional attributes: data-url (API origin, defaults to the script's origin),
 *   data-color, data-logo, data-position (br|bl), data-greeting, data-title.
 */
(function () {
  'use strict';

  if (window.__SNAP_WIDGET_LOADED) return;
  window.__SNAP_WIDGET_LOADED = true;

  var script = document.currentScript;
  if (!script) {
    // Fallback: find the last snap widget script tag.
    var all = document.getElementsByTagName('script');
    for (var i = all.length - 1; i >= 0; i--) {
      if (all[i].src && all[i].src.indexOf('widget.js') !== -1) { script = all[i]; break; }
    }
  }
  var attr = function (name, dflt) {
    var v = script && script.getAttribute(name);
    return v === null || v === undefined || v === '' ? dflt : v;
  };

  var BOT_ID = attr('data-bot', '');
  var API = attr('data-url', '');
  if (!API) {
    try { API = script && script.src ? new URL(script.src).origin : location.origin; }
    catch (e) { API = location.origin; }
  }
  API = String(API).replace(/\/+$/, '');
  var OVER_COLOR = attr('data-color', '');
  var OVER_LOGO = attr('data-logo', '');
  var OVER_POS = attr('data-position', '');
  var OVER_GREETING = attr('data-greeting', '');
  var OVER_TITLE = attr('data-title', '');

  if (!BOT_ID) { console.error('[SNAP] Missing data-bot attribute on the widget script tag.'); return; }

  var SID_KEY = 'snap_session_' + BOT_ID;
  var sessionId = (function () {
    try {
      var v = localStorage.getItem(SID_KEY);
      if (!v) { v = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(36).slice(2); localStorage.setItem(SID_KEY, v); }
      return v;
    } catch (e) { return 'sess-' + Date.now(); }
  })();

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function safeUrl(u) {
    return /^https?:\/\//i.test(String(u || '')) ? String(u) : null;
  }
  function mdLite(s) {
    return esc(s)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(https?:\/\/[^\s<]+)/g, function (m) {
        return '<a href="' + m + '" target="_blank" rel="noopener noreferrer">' + m + '</a>';
      })
      .replace(/\n/g, '<br>');
  }

  var CSS = [
    ':host{all:initial;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}',
    '*{box-sizing:border-box}',
    '.root{position:fixed;z-index:2147483000;bottom:20px;right:20px;--brand:#4f46e5}',
    '.root.bl{right:auto;left:20px}',
    '.panel{position:absolute;bottom:72px;right:0;width:min(380px,calc(100vw - 32px));height:min(560px,calc(100dvh - 110px));',
    '  background:#fff;border-radius:16px;box-shadow:0 12px 48px rgba(17,24,39,.22);display:flex;flex-direction:column;overflow:hidden;',
    '  opacity:0;transform:translateY(12px);pointer-events:none;transition:opacity .18s ease,transform .18s ease}',
    '.root.bl .panel{right:auto;left:0}',
    '.open .panel{opacity:1;transform:none;pointer-events:auto}',
    '.panel.full{position:fixed;inset:0;width:100%;height:100%;border-radius:0;bottom:0}',
    // F11: the .panel display:flex rule overrides the UA's [hidden] style, so
    // the closed panel stayed in the accessibility tree — hide it for real.
    '.panel[hidden]{display:none!important}',
    '.head{background:var(--brand);color:#fff;padding:14px 16px;display:flex;align-items:center;gap:12px;flex:none}',
    '.head img{width:34px;height:34px;border-radius:50%;object-fit:cover}',
    '.head .avatar{width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.22);display:flex;align-items:center;justify-content:center;font-size:17px}',
    '.head .t{font-weight:700;font-size:15px;line-height:1.2}',
    '.head .s{font-size:11.5px;opacity:.85}',
    '.head .x{margin-left:auto;background:rgba(255,255,255,.18);border:none;color:#fff;width:30px;height:30px;border-radius:8px;font-size:15px;cursor:pointer}',
    '.log{flex:1;overflow-y:auto;padding:14px;background:#f7f7fb;display:flex;flex-direction:column;gap:9px}',
    '.m{max-width:85%;padding:9px 12px;border-radius:13px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:break-word}',
    '.m.user{align-self:flex-end;background:var(--brand);color:#fff;border-bottom-right-radius:4px}',
    '.m.bot{align-self:flex-start;background:#fff;border:1px solid #e5e7eb;border-bottom-left-radius:4px}',
    '.m a{color:#4f46e5}',
    '.srcs{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px}',
    '.src{font-size:11px;color:#4f46e5;background:#eef2ff;padding:2px 8px;border-radius:999px;text-decoration:none;cursor:default}',
    '.src[href]{cursor:pointer}',
    '.note{align-self:center;font-size:11.5px;color:#6b7280;background:#f3f4f6;border-radius:999px;padding:3px 10px}',
    '.typing{display:inline-flex;gap:4px;align-items:center;height:18px}',
    '.typing i{width:6px;height:6px;border-radius:50%;background:#9ca3af;display:inline-block;animation:snb 1s infinite}',
    '.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}',
    '@keyframes snb{0%,100%{opacity:.35;transform:translateY(0)}50%{opacity:1;transform:translateY(-3px)}}',
    '.lead{align-self:stretch;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:11px;font-size:13px}',
    '.lead input{width:100%;padding:7px 9px;margin-top:6px;border:1px solid #e5e7eb;border-radius:8px;font-size:13px}',
    '.lead button{margin-top:8px;width:100%;background:var(--brand);color:#fff;border:none;padding:8px;border-radius:8px;font-size:13px;cursor:pointer}',
    '.foot{flex:none;padding:10px;border-top:1px solid #e5e7eb;background:#fff;display:flex;gap:8px}',
    '.foot input{flex:1;padding:11px 12px;border:1px solid #e5e7eb;border-radius:10px;font-size:14.5px;outline:none}',
    '.foot input:focus{border-color:var(--brand)}',
    '.foot button{background:var(--brand);color:#fff;border:none;border-radius:10px;width:44px;font-size:16px;cursor:pointer}',
    '.fab{width:56px;height:56px;border-radius:50%;border:none;background:var(--brand);color:#fff;font-size:24px;cursor:pointer;',
    '  box-shadow:0 8px 24px rgba(17,24,39,.28);display:flex;align-items:center;justify-content:center}',
    '.fab img{width:28px;height:28px;border-radius:50%;object-fit:cover}',
    '@media (max-width:480px){.root{bottom:12px;right:12px}.root.bl{right:auto;left:12px}}'
  ].join('');

  var host = document.createElement('div');
  host.setAttribute('data-snap', BOT_ID);
  var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var style = document.createElement('style');
  style.textContent = CSS;
  shadow.appendChild(style);

  var root = document.createElement('div');
  root.className = 'root' + (OVER_POS === 'bl' ? ' bl' : '');
  root.innerHTML =
    '<div class="panel" role="dialog" aria-label="Chat" hidden>' +
    '  <div class="head">' +
    '    <span class="avatar">\uD83D\uDCAC</span>' +
    '    <div><div class="t">Assistant</div><div class="s">Powered by SNAP</div></div>' +
    '    <button class="x" aria-label="Close chat">\u2715</button>' +
    '  </div>' +
    '  <div class="log" role="log" aria-live="polite"></div>' +
    '  <div class="foot">' +
    '    <input type="text" placeholder="Type your question\u2026" aria-label="Message">' +
    '    <button aria-label="Send">\u27A4</button>' +
    '  </div>' +
    '</div>' +
    '<button class="fab" aria-label="Open chat">\uD83D\uDCAC</button>';
  shadow.appendChild(root);

  var panel = shadow.querySelector('.panel');
  var fab = shadow.querySelector('.fab');
  // On phones the panel uses the full screen instead of the small bubble (F-14).
  var smallMq = window.matchMedia ? window.matchMedia('(max-width: 480px)') : null;
  function applyPanelSize() { panel.classList.toggle('full', !!(smallMq && smallMq.matches)); }
  applyPanelSize();
  if (smallMq) {
    if (smallMq.addEventListener) smallMq.addEventListener('change', applyPanelSize);
    else if (smallMq.addListener) smallMq.addListener(applyPanelSize);
  }
  var log = shadow.querySelector('.log');
  var headEl = shadow.querySelector('.head');
  var input = shadow.querySelector('.foot input');
  var sendBtn = shadow.querySelector('.foot button');
  var isOpen = false;
  var brand = {};
  var lastUnanswered = '';

  function setOpen(open) {
    isOpen = open;
    panel.hidden = !open;
    if (open) {
      // With the [hidden] fix the panel goes display:none; wait one frame
      // before adding .open so the fade-in transition still runs.
      requestAnimationFrame(function () { root.classList.add('open'); });
    } else {
      root.classList.remove('open');
    }
    fab.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
    if (open) { setTimeout(function () { input.focus(); }, 60); }
  }
  fab.addEventListener('click', function () { setOpen(!isOpen); });
  shadow.querySelector('.x').addEventListener('click', function () { setOpen(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && isOpen) setOpen(false); });

  function addMsg(cls, html) {
    var d = document.createElement('div');
    d.className = 'm ' + cls;
    d.innerHTML = html || '';
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  }
  function addNote(text) {
    var d = document.createElement('div');
    d.className = 'note';
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
  }
  function addSources(el, sources) {
    if (!sources || !sources.length) return;
    var w = document.createElement('div');
    w.className = 'srcs';
    sources.forEach(function (s) {
      if (!s || !s.title) return;
      var a = document.createElement('a');
      a.className = 'src';
      a.textContent = s.title + (s.score != null ? ' \u00b7 ' + s.score : '');
      var u = safeUrl(s.url);
      if (u) { a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      w.appendChild(a);
    });
    if (w.children.length) { el.appendChild(w); log.scrollTop = log.scrollHeight; }
  }
  function addLeadForm() {
    var d = document.createElement('div');
    d.className = 'lead';
    d.innerHTML = '<b>Leave your contact details</b> and the team will get back to you.' +
      '<input placeholder="Name" aria-label="Your name">' +
      '<input placeholder="Email" aria-label="Your email">' +
      '<input placeholder="Phone" aria-label="Your phone number">' +
      '<button>Send</button>';
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    var btn = d.querySelector('button');
    btn.addEventListener('click', function () {
      var payload = {
        botId: BOT_ID,
        sessionId: sessionId,
        name: d.querySelectorAll('input')[0].value.trim(),
        email: d.querySelectorAll('input')[1].value.trim(),
        phone: d.querySelectorAll('input')[2].value.trim(),
        question: lastUnanswered, // F11: the question that triggered the handoff
      };
      if (!payload.name && !payload.email && !payload.phone) { btn.textContent = 'Add at least one field'; return; }
      btn.disabled = true; btn.textContent = 'Sending\u2026';
      fetch(API + '/api/public/lead', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }).then(function (r) { return r.json(); }).then(function (j) {
        d.innerHTML = j.ok ? '<b>Thank you!</b> The team will reach out soon.' : '<b>' + esc(j.error || 'Could not send.') + '</b>';
      }).catch(function () { d.innerHTML = '<b>Network error \u2014 please try again.</b>'; });
    });
  }

  function streamChat(payload, handlers) {
    return fetch(API + '/api/public/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (r) {
      if (!r.ok || !r.body) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          throw new Error(j.error || ('HTTP ' + r.status));
        });
      }
      var reader = r.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      function pump() {
        return reader.read().then(function (res) {
          if (res.done) { if (handlers.end) handlers.end(); return; }
          buf += dec.decode(res.value, { stream: true });
          var i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            var frame = buf.slice(0, i); buf = buf.slice(i + 2);
            var dataLine = null;
            frame.split('\n').forEach(function (l) { if (l.indexOf('data:') === 0) dataLine = l.slice(5).trim(); });
            if (dataLine !== null) {
              try { handlers.event(JSON.parse(dataLine)); } catch (e) { /* ignore malformed frame */ }
            }
          }
          return pump();
        });
      }
      return pump();
    });
  }

  var busy = false;
  function ask(text) {
    if (busy) return;
    text = String(text || '').trim();
    if (!text) return;
    busy = true;
    addMsg('user', esc(text));
    var bot = addMsg('bot', '<span class="typing"><i></i><i></i><i></i></span>');
    var acc = '';
    var sources = null;
    var offered = false;
    var done = false;

    function finish() {
      if (done) return;
      done = true;
      if (!acc) bot.textContent = 'No response received \u2014 please try again.';
      busy = false;
      input.focus();
    }

    streamChat({ botId: BOT_ID, sessionId: sessionId, message: text.slice(0, 2000) }, {
      event: function (evt) {
        if (evt.type === 'meta') {
          sources = evt.sources || null;
          if (evt.note) addNote(evt.note);
        } else if (evt.type === 'token' && evt.t) {
          if (!acc) bot.innerHTML = '';
          acc += evt.t;
          bot.innerHTML = mdLite(acc);
          log.scrollTop = log.scrollHeight;
        } else if (evt.type === 'notice') {
          addNote(evt.message);
        } else if (evt.type === 'done') {
          if (acc) addSources(bot, sources);
          if (evt.leadOffer && !offered) { offered = true; lastUnanswered = text; addLeadForm(); }
          finish();
        } else if (evt.type === 'error') {
          bot.textContent = evt.message || 'Something went wrong.';
          finish();
        }
      },
      end: finish,
    }).catch(function (e) {
      bot.textContent = e && e.message ? e.message : 'Connection problem \u2014 please try again.';
      finish();
    });
  }

  sendBtn.addEventListener('click', function () { ask(input.value); input.value = ''; });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { ask(input.value); input.value = ''; } });

  // Load bot branding, then greet.
  fetch(API + '/api/public/bots/' + encodeURIComponent(BOT_ID))
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) return;
      brand = j.bot.brand || {};
      var color = OVER_COLOR || brand.color;
      if (color) root.style.setProperty('--brand', color);
      var logo = OVER_LOGO || brand.logoUrl;
      if (logo && /^https?:\/\//i.test(logo)) {
        var img = document.createElement('img');
        img.src = logo; img.alt = '';
        var av = headEl.querySelector('.avatar');
        if (av) { av.textContent = ''; av.appendChild(img); }
        var fi = document.createElement('img');
        fi.src = logo; fi.alt = '';
        fab.textContent = ''; fab.appendChild(fi);
      }
      headEl.querySelector('.t').textContent = OVER_TITLE || brand.title || j.bot.name;
      var greeting = OVER_GREETING || j.bot.greeting;
      if (greeting) addMsg('bot', mdLite(greeting));
    })
    .catch(function () { /* still usable with defaults */ });

  document.body.appendChild(host);
})();
