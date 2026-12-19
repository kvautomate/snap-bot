import React, { useEffect, useState, useRef } from 'react';
import { rapi, uploadFile } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Knowledge tab: files (upload → background extraction), pasted text, URL/sitemap
// crawls, document list with statuses, delete, reindex, FAQ storm management.
export default function Knowledge({ wsId, deploymentId, dep, bot }) {
  const botId = dep.deployment.resources.botId;
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [textName, setTextName] = useState('');
  const [crawlUrl, setCrawlUrl] = useState('');
  const [crawlKind, setCrawlKind] = useState('site');
  const [maxPages, setMaxPages] = useState(200);
  const [upProgress, setUpProgress] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reindexInfo, setReindexInfo] = useState(null);
  const fileRef = useRef(null);
  const toast = useToastPush();

  const load = async () => {
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/docs`);
      setData(j);
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [deploymentId]);

  async function onFiles(files) {
    for (const f of files) {
      try {
        setUpProgress({ name: f.name, pct: 0 });
        await uploadFile(wsId, deploymentId, botId, f, (pct) => setUpProgress({ name: f.name, pct }));
        toast(`${f.name} uploaded — extraction runs in the background.`);
      } catch (e) {
        toast(`${f.name}: ${e.message}`, 'err');
      }
    }
    setUpProgress(null);
    load();
  }

  async function ingestText() {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/ingest`, { body: { text, name: textName || 'Pasted text' } });
      toast(`Ingested ${j.chunks} chunks (${j.backend}).`);
      setText(''); setTextName('');
      load();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  async function startCrawl() {
    if (!crawlUrl.trim()) return;
    setBusy(true);
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/crawl`, { body: { url: crawlUrl, kind: crawlKind, maxPages: Number(maxPages) || 200 } });
      toast(j.note || 'Crawl started.');
      load();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  async function reindex() {
    setBusy(true);
    setReindexInfo(null);
    try {
      let after = null;
      let total = 0;
      for (let i = 0; i < 50; i++) {
        const j = await rapi(wsId, deploymentId, `bots/${botId}/reindex`, { body: { nextAfter: after, limit: 25 } });
        total += j.processed;
        setReindexInfo({ processed: total, remaining: j.remaining, backend: j.backend });
        if (!j.remaining) break;
        after = j.nextAfter;
      }
      toast('Reindex complete (' + total + ' vectors).');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
      load();
    }
  }

  async function deleteDoc(doc) {
    if (!confirm(`Delete "${doc.name}" and its chunks?`)) return;
    try {
      await rapi(wsId, deploymentId, `bots/${botId}/docs/${doc.id}`, { method: 'DELETE' });
      load();
    } catch (e) { toast(e.message, 'err'); }
  }

  if (!data) return <p className="sub">Loading knowledge…</p>;
  const statusPill = (s) => <span className={'pill ' + (s === 'ready' ? 'ok' : s === 'failed' ? 'err' : 'warn')}>{s}</span>;

  return (
    <>
      <h2>Upload files</h2>
      <p className="sub">PDF, DOCX, XLSX, CSV, HTML, Markdown and plain text. Extraction (Cloudflare toMarkdown for PDFs, local for the rest) runs in a background Workflow — the list below updates automatically.</p>
      <div className="card">
        <input ref={fileRef} type="file" multiple hidden
          accept=".pdf,.docx,.xlsx,.xls,.csv,.tsv,.html,.htm,.md,.txt,.json"
          onChange={(e) => onFiles([...e.target.files])} />
        <button className="btn" onClick={() => fileRef.current && fileRef.current.click()}>Choose files</button>
        {upProgress && (
          <div style={{ marginTop: 10, minWidth: 260 }}>
            <div>Uploading <b>{upProgress.name}</b> — {upProgress.pct}%</div>
            <div className="bar"><i style={{ width: upProgress.pct + '%' }} /></div>
          </div>
        )}
      </div>

      <h2>Paste text</h2>
      <div className="card">
        <input type="text" placeholder="Title (optional)" value={textName} onChange={(e) => setTextName(e.target.value)} />
        <textarea rows={5} placeholder="Paste policies, FAQs, product info…" value={text} onChange={(e) => setText(e.target.value)} />
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn" onClick={ingestText} disabled={busy || !text.trim()}>Ingest text</button>
        </div>
      </div>

      <h2>Crawl a website or sitemap</h2>
      <div className="card">
        <div className="row">
          <input type="text" style={{ flex: 1, minWidth: 240 }} placeholder="https://example.com or https://example.com/sitemap.xml"
            value={crawlUrl} onChange={(e) => setCrawlUrl(e.target.value)} />
          <select value={crawlKind} onChange={(e) => setCrawlKind(e.target.value)}>
            <option value="site">Auto (robots/sitemap → BFS)</option>
            <option value="sitemap">Sitemap URL</option>
          </select>
          <input type="number" min="1" max="500" value={maxPages} onChange={(e) => setMaxPages(e.target.value)} style={{ width: 90 }} title="Max pages" />
          <button className="btn" onClick={startCrawl} disabled={busy || !crawlUrl.trim()}>Start crawl</button>
        </div>
        {data.jobs.length > 0 && (
          <table style={{ marginTop: 10 }}>
            <thead><tr><th>Crawl job</th><th>Status</th><th>Pages</th><th>Root</th></tr></thead>
            <tbody>
              {data.jobs.map((j) => (
                <tr key={j.id}>
                  <td className="mono">{j.kind}</td>
                  <td>{statusPill(j.status)}{j.error ? ' ' + j.error.slice(0, 80) : ''}</td>
                  <td>{j.pages_done || 0} done · {j.pages_ok || 0} ok · {j.pages_failed || 0} failed</td>
                  <td className="mono" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>{j.root}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <h2>Documents &amp; files <span className="pill">{data.chunks} chunks</span></h2>
      <div className="card tablewrap">
        {data.docs.length === 0 && data.files.length === 0 ? <p className="sub">Nothing ingested yet.</p> : (
          <table>
            <thead><tr><th>Name</th><th>Source</th><th>Status</th><th>Chunks</th><th></th></tr></thead>
            <tbody>
              {data.files.map((f) => (
                <tr key={'f' + f.id}>
                  <td><b>{f.name}</b></td>
                  <td>file · {f.mime}</td>
                  <td>{statusPill(f.status)}{f.error ? <span className="sub"> {f.error.slice(0, 100)}</span> : null}</td>
                  <td>—</td>
                  <td></td>
                </tr>
              ))}
              {data.docs.map((d) => (
                <tr key={d.id}>
                  <td><b>{d.name}</b></td>
                  <td className="mono" style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.source_type}{d.source_ref ? ' · ' + d.source_ref : ''}</td>
                  <td>{statusPill(d.status)}{d.error ? <span className="sub"> {d.error.slice(0, 100)}</span> : null}</td>
                  <td>{d.chunk_count}</td>
                  <td><button className="btn sm danger" onClick={() => deleteDoc(d)}>Delete</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn secondary" onClick={reindex} disabled={busy}>Reindex all knowledge</button>
          {reindexInfo && <span className="sub">processed {reindexInfo.processed} · remaining {reindexInfo.remaining} · backend {reindexInfo.backend}</span>}
        </div>
      </div>
    </>
  );
}
