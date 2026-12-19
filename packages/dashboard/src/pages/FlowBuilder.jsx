import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ReactFlow, Background, Controls, MiniMap,
  addEdge, useNodesState, useEdgesState,
  MarkerType,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { rapi } from '../api.js';
import { useToastPush } from '../hooks.jsx';

// Node catalog mirrors shared/src/flows.js NODE_TYPES (kept in sync manually;
// a shared import would pull the whole flow engine into the bundle — fine, but
// the runtime NODE_TYPES config fields drive the editor below, so it is
// duplicated deliberately with the same shapes).
const CATALOG = {
  'trigger.channel': { label: 'Trigger (Channel)', color: '#4f46e5', outputs: [''], config: [
    ['channels', 'Channels (csv, empty = all)', 'text', false],
  ] },
  'knowledge.storm': { label: 'Knowledge: FAQ match', color: '#0ea5e9', outputs: [''], config: [
    ['threshold', 'Threshold 0-1 (default 0.88)', 'text', false],
  ] },
  'knowledge.search': { label: 'Knowledge: search', color: '#0ea5e9', outputs: [''], config: [
    ['topK', 'topK', 'number', false],
    ['threshold', 'Threshold 0-1 (default 0.75)', 'text', false],
  ] },
  'data.query': { label: 'Live data: query', color: '#10b981', outputs: [''], config: [
    ['intents', 'intents (auto or connection id)', 'text', false],
    ['template', 'Result template "{key}: {value}"', 'text', false],
  ] },
  'db.sql': { label: 'Database: NL→SQL', color: '#10b981', outputs: [''], config: [
    ['connectionId', 'Connection id', 'text', true],
    ['question', 'Fixed question (empty = visitor question)', 'text', false],
  ] },
  'llm.answer': { label: 'AI: answer', color: '#f59e0b', outputs: [''], config: [
    ['persona', 'Persona override', 'textarea', false],
    ['useTools', 'Use DB tools (yes/no)', 'text', false],
    ['maxToolCalls', 'Max tool calls', 'number', false],
    ['fallbackToVerbatim', 'Fallback to top chunk (yes/no)', 'text', false],
  ] },
  'logic.condition': { label: 'Logic: condition', color: '#8b5cf6', outputs: ['true', 'false'], config: [
    ['expr', 'Expression (e.g. refusal == true)', 'text', true],
  ] },
  'action.reply': { label: 'Action: reply text', color: '#ef4444', outputs: [''], config: [
    ['mode', 'mode: fixed|storm|live|refusal', 'text', false],
    ['text', 'Fixed text', 'textarea', false],
  ] },
  'action.handoff': { label: 'Action: human handoff', color: '#ef4444', outputs: [''], config: [
    ['message', 'Message override', 'text', false],
  ] },
  'action.webhook': { label: 'Action: webhook', color: '#ef4444', outputs: [''], config: [
    ['url', 'POST URL', 'text', true],
    ['bodyJson', 'Body template', 'textarea', false],
  ] },
  'action.email': { label: 'Action: email', color: '#ef4444', outputs: [''], config: [
    ['to', 'To', 'text', true],
    ['subject', 'Subject', 'text', false],
  ] },
};

let idSeq = 1;
const nextId = () => 'n' + Date.now().toString(36) + (idSeq++);

function nodeDetail(n) {
  const cfg = n.config || {};
  if (n.type === 'logic.condition') return cfg.expr || '';
  if (n.type === 'action.reply') return 'mode: ' + (cfg.mode || 'fixed');
  if (n.type === 'db.sql') return cfg.connectionId ? 'conn ' + cfg.connectionId.slice(0, 8) : '';
  if (n.type === 'llm.answer') return (cfg.useTools === 'yes' ? 'tools on' : 'tools off');
  return '';
}

export default function FlowBuilder({ wsId, deploymentId, dep, bot, reloadBot }) {
  const botId = dep.deployment.resources.botId;
  const [flow, setFlow] = useState(null);
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const [selected, setSelected] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [testQ, setTestQ] = useState('');
  const [trace, setTrace] = useState(null);
  const [busy, setBusy] = useState(false);
  const toast = useToastPush();

  useEffect(() => {
    if (!bot) return;
    const f = bot.flow_json || { version: 2, nodes: [], edges: [] };
    setFlow(f);
    setNodes((f.nodes || []).map((n) => ({
      id: n.id, type: 'snap', position: { x: n.x || 0, y: n.y || 0 },
      data: { snap: n }, selected: false,
    })));
    setEdges((f.edges || []).map((e) => ({
      id: e.id || ('e' + Math.random().toString(36).slice(2, 8)),
      source: e.from, target: e.to,
      label: e.from.includes(':') ? e.from.split(':')[1] : undefined,
      markerEnd: { type: MarkerType.ArrowClosed },
      animated: false,
    })));
    setDirty(false);
  }, [bot]);

  const nodeTypes = useMemo(() => ({
    snap: ({ data, selected }) => {
      const n = data.snap;
      const spec = CATALOG[n.type] || { label: n.type, color: '#999' };
      return (
        <div className={'fnode' + (selected ? ' selected' : '')} onClick={() => setSelected(n)}>
          <div className="fntitle"><span className="dot" style={{ background: spec.color }} />{spec.label}</div>
          <div className="fdetail">{nodeDetail(n)}</div>
        </div>
      );
    },
  }), []);

  const onConnect = useCallback((params) => {
    setEdges((eds) => addEdge({ ...params, markerEnd: { type: MarkerType.ArrowClosed } }, eds));
    setDirty(true);
  }, [setEdges]);

  function addNode(type) {
    const n = { id: nextId(), type, x: 80 + Math.random() * 500, y: 80 + Math.random() * 300, config: {} };
    setFlow((f) => ({ ...f, nodes: [...(f.nodes || []), n] }));
    setNodes((ns) => [...ns, { id: n.id, type: 'snap', position: { x: n.x, y: n.y }, data: { snap: n } }]);
    setSelected(n);
    setDirty(true);
  }

  function updateSelected(patch) {
    if (!selected) return;
    const updated = { ...selected, config: { ...selected.config, ...patch } };
    setFlow((f) => ({ ...f, nodes: (f.nodes || []).map((n) => (n.id === updated.id ? updated : n)) }));
    setNodes((ns) => ns.map((m) => (m.id === updated.id ? { ...m, data: { snap: updated } } : m)));
    setSelected(updated);
    setDirty(true);
  }

  function deleteSelected() {
    if (!selected) return;
    setFlow((f) => ({
      ...f,
      nodes: (f.nodes || []).filter((n) => n.id !== selected.id),
      edges: (f.edges || []).filter((e) => !String(e.from).startsWith(selected.id) && !String(e.to).startsWith(selected.id)),
    }));
    setNodes((ns) => ns.filter((m) => m.id !== selected.id));
    setEdges((es) => es.filter((e) => e.source !== selected.id && e.target !== selected.id));
    setSelected(null);
    setDirty(true);
  }

  // keep flow.edges in sync with the canvas graph (pure helper)
  function canvasToFlowEdges(currentEdges) {
    return currentEdges.map((e) => {
      const srcNode = nodes.find((n) => n.id === e.source);
      const port = e.sourceHandle || '';
      const spec = srcNode ? CATALOG[srcNode.data.snap.type] : null;
      const from = port && spec && spec.outputs.length > 1 ? e.source + ':' + port : e.source;
      return { id: e.id, from, to: e.target };
    });
  }

  async function save() {
    const finalEdges = canvasToFlowEdges(edges);
    const payload = {
      version: 2,
      name: flow.name || 'Custom',
      nodes: flow.nodes,
      edges: finalEdges.length ? finalEdges : flow.edges,
    };
    setBusy(true);
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/flow`, { body: { flow: payload } });
      if (!j.ok && j.errors) { toast('Flow errors: ' + j.errors.join(' '), 'err'); return; }
      toast('Flow saved.');
      setDirty(false);
      reloadBot();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  function resetPreset() {
    if (!confirm('Replace this flow with the Support-bot preset?')) return;
    rapi(wsId, deploymentId, `bots/${botId}/flow`, { body: { flow: { ...PRESET } } })
      .then(() => { toast('Preset restored.'); reloadBot(); })
      .catch((e) => toast(e.message, 'err'));
  }

  async function runDebug() {
    if (!testQ.trim()) return;
    setBusy(true);
    try {
      const j = await rapi(wsId, deploymentId, `bots/${botId}/try`, { body: { question: testQ } });
      setTrace(j);
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  const spec = selected && CATALOG[selected.type];
  const fieldRows = (n) => {
    if (!n) return null;
    return (spec.config || []).map(([key, label, kind, required]) => (
      <div key={key}>
        <label>{label}{required ? ' *' : ''}</label>
        {kind === 'textarea' ? (
          <textarea value={n.config[key] || ''} onChange={(e) => updateSelected({ [key]: e.target.value })} />
        ) : (
          <input type={kind === 'number' ? 'number' : 'text'} value={n.config[key] || ''}
            onChange={(e) => updateSelected({ [key]: e.target.value })} />
        )}
      </div>
    ));
  };

  return (
    <>
      <h2>Flow builder</h2>
      <p className="sub">Drag nodes from the palette, connect outputs to inputs, click a node to edit it. The Support-bot preset mirrors the proven v1 engine. Conditions route on state: <span className="mono">refusal, liveCount, stormMatch, hasContext, topScore</span>.</p>
      <div className="palette">
        {Object.entries(CATALOG).map(([type, s]) => (
          <span key={type} className="pitem" onClick={() => addNode(type)} title={'Add ' + s.label}>
            <span className="dot" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: s.color, marginRight: 6 }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="fbwrap">
        <ReactFlow
          nodes={nodes} edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={(c) => { onNodesChange(c); if (c.some((ch) => ch.type === 'position' && ch.dragging)) setDirty(true); }}
          onEdgesChange={(c) => { onEdgesChange(c); if (c.some((ch) => ch.type === 'remove')) setDirty(true); }}
          onConnect={onConnect}
          onEdgeClick={(e, edge) => { if (confirm('Delete this connection?')) { setEdges((es) => es.filter((x) => x.id !== edge.id)); setDirty(true); } }}
          fitView
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={18} />
          <Controls />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </div>

      <div className="grid2" style={{ marginTop: 12 }}>
        <div className="card">
          <b>{selected ? 'Node: ' + (spec ? spec.label : selected.type) : 'Select a node'}</b>
          {selected ? (
            <>
              {fieldRows(selected)}
              <div className="row" style={{ marginTop: 10 }}>
                <button className="btn sm danger" onClick={deleteSelected}>Delete node</button>
              </div>
            </>
          ) : <p className="sub">Click a node on the canvas to edit its configuration.</p>}
        </div>
        <div className="card">
          <b>Save &amp; debug</b>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn" onClick={save} disabled={busy || !dirty}>{dirty ? 'Save flow' : 'Saved'}</button>
            <button className="btn secondary" onClick={resetPreset}>Restore preset</button>
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <input type="text" style={{ flex: 1, minWidth: 160 }} placeholder="Test question…" value={testQ} onChange={(e) => setTestQ(e.target.value)} />
            <button className="btn accent" onClick={runDebug} disabled={busy}>Run</button>
          </div>
          {trace && (
            <div style={{ marginTop: 10 }}>
              <div className="kv">
                <b>Layer</b><span>{trace.layer}</span>
                <b>Reply</b><span>{String(trace.reply || '').slice(0, 200)}</span>
                <b>Sources</b><span>{(trace.sources || []).map((s) => s.title).join(', ') || '—'}</span>
              </div>
              <div style={{ marginTop: 8 }}>
                {(trace.trace || []).map((s, i) => (
                  <div key={i} className="logstep">
                    <span className={'pill ' + (s.ok ? 'ok' : 'err')}>{s.ok ? 'ok' : 'fail'}</span>
                    <span className="nm">{s.label}</span>
                    <span>{s.detail} ({s.ms} ms)</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// The Support-bot preset — mirrors shared/src/flows.js cascadePresetFlow().
const PRESET = {
  version: 2,
  name: 'Support bot (recommended)',
  nodes: [
    { id: 'trigger', type: 'trigger.channel', x: 40, y: 240, config: { channels: '' } },
    { id: 'refusal', type: 'logic.condition', x: 320, y: 240, config: { expr: 'refusal == true' } },
    { id: 'reply-refusal', type: 'action.reply', x: 600, y: 60, config: { mode: 'refusal', text: '' } },
    { id: 'live', type: 'data.query', x: 600, y: 240, config: { intents: 'auto', template: '' } },
    { id: 'live-cond', type: 'logic.condition', x: 880, y: 240, config: { expr: 'liveCount > 0' } },
    { id: 'reply-live', type: 'action.reply', x: 1160, y: 120, config: { mode: 'live', text: '' } },
    { id: 'storm', type: 'knowledge.storm', x: 1160, y: 300, config: { threshold: '' } },
    { id: 'storm-cond', type: 'logic.condition', x: 1440, y: 300, config: { expr: 'stormMatch == true' } },
    { id: 'reply-storm', type: 'action.reply', x: 1720, y: 190, config: { mode: 'storm', text: '' } },
    { id: 'search', type: 'knowledge.search', x: 1720, y: 380, config: { topK: 5, threshold: '' } },
    { id: 'ctx-cond', type: 'logic.condition', x: 2000, y: 380, config: { expr: 'hasContext == true' } },
    { id: 'answer', type: 'llm.answer', x: 2280, y: 300, config: { useTools: 'no', fallbackToVerbatim: 'yes' } },
    { id: 'handoff', type: 'action.handoff', x: 2280, y: 460, config: { message: '' } },
  ],
  edges: [
    { id: 'e1', from: 'trigger', to: 'refusal' },
    { id: 'e2', from: 'refusal:true', to: 'reply-refusal' },
    { id: 'e3', from: 'refusal:false', to: 'live' },
    { id: 'e4', from: 'live', to: 'live-cond' },
    { id: 'e5', from: 'live-cond:true', to: 'reply-live' },
    { id: 'e6', from: 'live-cond:false', to: 'storm' },
    { id: 'e7', from: 'storm', to: 'storm-cond' },
    { id: 'e8', from: 'storm-cond:true', to: 'reply-storm' },
    { id: 'e9', from: 'storm-cond:false', to: 'search' },
    { id: 'e10', from: 'search', to: 'ctx-cond' },
    { id: 'e11', from: 'ctx-cond:true', to: 'answer' },
    { id: 'e12', from: 'ctx-cond:false', to: 'handoff' },
  ],
};
