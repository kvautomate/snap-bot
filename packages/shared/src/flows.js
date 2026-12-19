// SNAP v2 — flow schema, node catalog, validation and the Cascade preset.
//
// A flow is a versioned JSON graph stored on the bot:
//   { version: 2, nodes: [{ id, type, x, y, config }], edges: [{ id, from, to, label }] }
// Edges may reference an output port: from = "nodeId" or "nodeId:port"
// (logic.condition has ports "true"/"false").
//
// The v1 Cascade engine ships as the preset flow "Support bot (recommended)" —
// refusal check → live-data router → FAQ storm match → knowledge retrieval →
// LLM synthesis with verbatim fallback → human handoff. Same semantics, now
// visible and editable on the canvas.

export const FLOW_VERSION = 2;

export const NODE_TYPES = {
  'trigger.channel': {
    label: 'Trigger (Channel)',
    category: 'Trigger',
    color: '#4f46e5',
    outputs: [''],
    config: [
      ['channels', 'Channels (empty = all)', 'text', false],
      ['help', 'Entry point of the flow. Runs once per incoming message. Checks the bot refusal list first (sets refusal in state).', 'help'],
    ],
    help: 'Entry point of the flow.',
  },
  'knowledge.storm': {
    label: 'Knowledge: FAQ match',
    category: 'Knowledge',
    color: '#0ea5e9',
    outputs: [''],
    config: [
      ['threshold', 'Match threshold 0-1 (default 0.88)', 'number', false],
      ['help', 'Matches the question against reviewed FAQ entries (Question Storm). Instant, free, cannot hallucinate.', 'help'],
    ],
    help: 'FAQ (Question Storm) match.',
  },
  'knowledge.search': {
    label: 'Knowledge: search',
    category: 'Knowledge',
    color: '#0ea5e9',
    outputs: [''],
    config: [
      ['topK', 'Number of chunks to retrieve', 'number', false],
      ['threshold', 'Confidence threshold 0-1 (default 0.6)', 'number', false],
      ['help', 'Hybrid retrieval (vector + keyword) over the bot knowledge with citations. Sets hasContext / topScore / sources in state.', 'help'],
    ],
    help: 'Hybrid retrieval with citations.',
  },
  'data.query': {
    label: 'Live data: query',
    category: 'Data',
    color: '#10b981',
    outputs: [''],
    config: [
      ['intents', 'Intent routing: auto (bot live intents) or a connector id', 'text', false],
      ['template', 'Result template, e.g. "{key}: {value}"', 'text', false],
      ['help', 'Runs the bot live-data intents (keyword routed) or a specific connector. Sets liveCount / liveText.', 'help'],
    ],
    help: 'Query live data sources (prices, stock, availability).',
  },
  'db.sql': {
    label: 'Database: NL → SQL',
    category: 'Data',
    color: '#10b981',
    outputs: [''],
    config: [
      ['connectionId', 'Database connection id', 'text', true],
      ['question', 'Ask a fixed question (empty = use the visitor question)', 'text', false],
      ['help', 'Generates and runs a guarded SELECT (read-only, allow-listed tables, LIMIT enforced) against the connection. Sets liveCount / liveText / lastSql.', 'help'],
    ],
    help: 'Guarded natural-language-to-SQL against a database connection.',
  },
  'llm.answer': {
    label: 'AI: answer',
    category: 'AI',
    color: '#f59e0b',
    outputs: [''],
    config: [
      ['persona', 'Persona / instructions override (empty = bot persona)', 'text', false],
      ['useTools', 'Let the AI call database tools (yes/no)', 'text', false],
      ['maxToolCalls', 'Max tool calls per message', 'number', false],
      ['fallbackToVerbatim', 'If the AI fails, reply with the top retrieved chunk (yes/no)', 'text', false],
      ['help', 'Synthesizes the final answer from retrieved context with the configured LLM. Streams to web/widget channels.', 'help'],
    ],
    help: 'LLM synthesis from retrieved context; terminal node that replies.',
  },
  'logic.condition': {
    label: 'Logic: condition',
    category: 'Logic',
    color: '#8b5cf6',
    outputs: ['true', 'false'],
    config: [
      ['expr', 'Expression, e.g. refusal == true | hasContext == true | liveCount > 0', 'text', true],
      ['help', 'Routes the flow. True and False ports connect to different paths.', 'help'],
    ],
    help: 'Branch on state (true/false outputs).',
  },
  'action.reply': {
    label: 'Action: reply text',
    category: 'Actions',
    color: '#ef4444',
    outputs: [''],
    config: [
      ['mode', 'fixed | storm | live | refusal', 'text', false],
      ['text', 'Fixed text (mode=fixed)', 'text', false],
      ['help', 'Terminal node: sends a reply. mode=storm/live uses the matched FAQ or live-data text; mode=refusal sends the refusal message.', 'help'],
    ],
    help: 'Terminal node that replies with text.',
  },
  'action.handoff': {
    label: 'Action: human handoff',
    category: 'Actions',
    color: '#ef4444',
    outputs: [''],
    config: [
      ['message', 'Handoff message override (empty = default)', 'text', false],
      ['help', 'Terminal node: offers the visitor a lead-capture form.', 'help'],
    ],
    help: 'Terminal node: offer human handoff + lead capture.',
  },
  'action.webhook': {
    label: 'Action: webhook',
    category: 'Actions',
    color: '#ef4444',
    outputs: [''],
    config: [
      ['url', 'POST endpoint URL', 'text', true],
      ['bodyJson', 'JSON body template, {question}/{reply}/{sessionId} allowed', 'text', false],
      ['help', 'Sends the conversation event to an external endpoint, then continues along the (single) output edge.', 'help'],
    ],
    help: 'POST the conversation event to an external endpoint.',
  },
  'action.email': {
    label: 'Action: email',
    category: 'Actions',
    color: '#ef4444',
    outputs: [''],
    config: [
      ['to', 'Recipient email address', 'text', true],
      ['subject', 'Subject template', 'text', false],
      ['help', 'Sends an email via the configured Resend key (Settings → Integrations). Continues along the output edge.', 'help'],
    ],
    help: 'Send an email notification (Resend).',
  },
};

// Node categories in palette order (dashboard builder).
export const NODE_CATEGORIES = ['Trigger', 'Knowledge', 'Data', 'AI', 'Logic', 'Actions'];

// The safe expression language for logic.condition. Grammar:
//   expr    := or
//   or      := and ("or" and)*
//   and     := cmp (("and") cmp)*
//   cmp     := unary (("=" | "==" | "!=" | ">=" | "<=" | ">" | "<") unary)?
//   unary   := ["!"|"not"] atom
//   atom    := number | string | true | false | null | path ("in" list)?
// Paths resolve against the execution state (dot notation). Unknown path → null.
// This is a hand-rolled tokenizer/parser — no eval(), pure, unit-tested.
const OPS = ['==', '!=', '>=', '<=', '=', '>', '<'];

function tokenize(expr) {
  const toks = [];
  let i = 0;
  const s = String(expr || '');
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1, buf = '';
      while (j < s.length && s[j] !== c) { buf += s[j]; j++; }
      toks.push({ t: 'str', v: buf });
      i = j + 1;
      continue;
    }
    if (/[\d.]/.test(c)) {
      let j = i;
      while (j < s.length && /[\d.]/.test(s[j])) j++;
      toks.push({ t: 'num', v: parseFloat(s.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_.]/.test(s[j])) j++;
      toks.push({ t: 'word', v: s.slice(i, j) });
      i = j;
      continue;
    }
    const two = s.slice(i, i + 2);
    let op = OPS.includes(two) ? two : null;
    if (!op && '()[],<>!=~'.includes(c)) op = c;
    if (op) { toks.push({ t: 'op', v: op }); i += op.length; continue; }
    throw new Error('Unknown character in condition: ' + c);
  }
  return toks;
}

function getPath(state, path) {
  let cur = state;
  for (const part of String(path).split('.')) {
    if (cur == null) return null;
    cur = cur[part];
  }
  return cur === undefined ? null : cur;
}

// Evaluate one condition expression against state. Throws on syntax errors so
// the builder can validate; the executor converts errors to a false port.
export function evalCondition(expr, state) {
  const toks = tokenize(expr);
  let pos = 0;
  const peek = () => toks[pos];
  const next = () => toks[pos++];

  function parseOr() {
    let v = parseAnd();
    while (peek() && peek().t === 'word' && peek().v === 'or') { next(); v = parseAnd() || v; }
    return v;
  }
  function parseAnd() {
    let v = parseCmp();
    while (peek() && peek().t === 'word' && peek().v === 'and') { next(); v = parseCmp() && v; }
    return v;
  }
  function parseCmp() {
    const left = parseUnary();
    const tk = peek();
    if (tk && tk.t === 'op' && OPS.includes(tk.v)) {
      next();
      const right = parseUnary();
      const l = left == null ? '' : left;
      const r = right == null ? '' : right;
      switch (tk.v) {
        case '=':
        case '==': return String(l) === String(r);
        case '!=': return String(l) !== String(r);
        case '>': return Number(l) > Number(r);
        case '<': return Number(l) < Number(r);
        case '>=': return Number(l) >= Number(r);
        case '<=': return Number(l) <= Number(r);
        default: return false;
      }
    }
    // bare word: "in [a, b]" list membership, else truthiness
    if (tk && tk.t === 'word' && tk.v === 'in' ) {
      next();
      const list = parseAtom();
      const items = Array.isArray(list) ? list.map(String) : String(list || '').split(',').map((x) => x.trim());
      return items.includes(String(left));
    }
    return !!left;
  }
  function parseUnary() {
    const tk = peek();
    if (tk && tk.t === 'op' && tk.v === '!') { next(); return !parseUnary(); }
    if (tk && tk.t === 'word' && (tk.v === 'not')) { next(); return !parseUnary(); }
    return parseAtom();
  }
  function parseAtom(literalWords = false) {
    const tk = next();
    if (!tk) throw new Error('Unexpected end of condition');
    if (tk.t === 'num') return tk.v;
    if (tk.t === 'str') return tk.v;
    if (tk.t === 'op' && tk.v === '(') {
      const v = parseOr();
      const close = next();
      if (!close || close.v !== ')') throw new Error('Missing ) in condition');
      return v;
    }
    if (tk.t === 'op' && tk.v === '[') {
      // a bare list literal: plain words are STRINGS here, not state paths
      const items = [];
      while (true) {
        const item = parseAtom(true);
        items.push(item);
        const sep = peek();
        if (sep && sep.t === 'op' && sep.v === ',') { next(); continue; }
        break;
      }
      const close = next();
      if (!close || close.v !== ']') throw new Error('Missing ] in condition');
      return items;
    }
    if (tk.t === 'word') {
      const w = tk.v;
      if (w === 'true') return true;
      if (w === 'false') return false;
      if (w === 'null') return null;
      if (literalWords) return w;
      return getPath(state, w);
    }
    throw new Error('Unexpected token in condition: ' + tk.v);
  }

  const result = parseOr();
  if (pos < toks.length) throw new Error('Unexpected trailing tokens in condition');
  return result;
}

// Validate a flow. Returns { ok, errors: [] }. Checks node types, unique ids,
// edge endpoints, ports and required config fields; conditions are parse-checked.
export function validateFlow(flow) {
  const errors = [];
  if (!flow || typeof flow !== 'object') return { ok: false, errors: ['Flow is not an object.'] };
  if (flow.version !== FLOW_VERSION) errors.push('Flow version must be ' + FLOW_VERSION + '.');
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  if (!nodes.length) errors.push('Flow has no nodes.');

  const byId = new Map();
  for (const n of nodes) {
    if (!n.id || typeof n.id !== 'string') { errors.push('A node is missing an id.'); continue; }
    if (byId.has(n.id)) errors.push('Duplicate node id: ' + n.id);
    if (!NODE_TYPES[n.type]) errors.push('Unknown node type: ' + n.type);
    byId.set(n.id, n);
    const spec = NODE_TYPES[n.type];
    if (spec) {
      for (const [key, label, kind, required] of spec.config || []) {
        if (!required) continue;
        const v = n.config && n.config[key];
        if (v === undefined || v === null || String(v).trim() === '') {
          errors.push(`Node "${n.id}" (${spec.label}): "${label}" is required.`);
        }
      }
      if (n.type === 'logic.condition' && n.config && n.config.expr) {
        try { evalCondition(n.config.expr, {}); } catch (e) {
          errors.push(`Node "${n.id}" condition: ${e.message}`);
        }
      }
    }
  }
  for (const e of edges) {
    if (!e.from || !e.to) { errors.push('An edge is missing from/to.'); continue; }
    const [fromId, port] = String(e.from).split(':');
    const toId = String(e.to).split(':')[0];
    const fromNode = byId.get(fromId);
    if (!fromNode) { errors.push('Edge references unknown node: ' + fromId); continue; }
    const spec = NODE_TYPES[fromNode.type];
    if (spec && port !== undefined && !spec.outputs.includes(port)) {
      errors.push(`Node "${fromId}" has no output port "${port}" (has: ${spec.outputs.join(', ') || '(default)'}).`);
    }
    if (!byId.get(toId)) errors.push('Edge references unknown node: ' + toId);
  }
  const triggers = nodes.filter((n) => n.type === 'trigger.channel');
  if (nodes.length && !triggers.length) errors.push('Flow needs a Trigger node.');
  if (triggers.length > 1) errors.push('Flow must have exactly one Trigger node.');
  return { ok: errors.length === 0, errors };
}

// The Cascade preset — v1's proven engine as an editable graph.
// Node ids are stable so the executor and the dashboard highlight them.
export function cascadePresetFlow() {
  const nodes = [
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
  ];
  const edges = [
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
  ];
  return { version: FLOW_VERSION, name: 'Support bot (recommended)', nodes, edges };
}
