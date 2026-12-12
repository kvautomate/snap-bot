# SNAP — self-hosted AI chatbot for websites, $0/month

SNAP is a complete, production-ready "chatbot trained on your documents" platform that
runs **entirely on the Cloudflare Workers free tier**. One Worker serves the API, the
dashboard and the embeddable widget. Knowledge, conversations, leads and configuration
live in Cloudflare D1. The client pays **$0/month** — no SaaS subscription, no hosting
bill, no API keys required to run.

```
Visitor on client website            Your dashboard (n8n-style)
   │ <script src="…/widget.js">          │ /dashboard
   ▼                                     ▼
           SNAP Worker (this repo) — API + static assets
           ├── Cascade engine: live-data → FAQ → retrieval → LLM → handoff
           ├── D1: chunks + vectors + storm + chats + leads + config
           ├── Live-data connectors: D1 · Supabase · Sheets · REST · Shopify · WooCommerce
           └── LLM: any OpenAI-compatible endpoint (Workers AI built in, no key)
```

## Feature list

- **Cascade answer engine** — refusal check → live-data router → **L1** instant
  precomputed FAQ answers → **L2** verbatim excerpts with citations → **L3** LLM
  synthesis (only with confident context, any OpenAI-compatible provider) →
  **L4** human handoff + lead capture. Deterministic layers cannot hallucinate.
- **Knowledge ingest** — paste text, or crawl a URL (HTML stripped; follows up to 20 same-domain pages),
  auto-chunking (≈900 chars, overlap), int8-quantized vectors (4× smaller) stored in D1,
  **offline hashing embedder fallback** so the app works with zero keys on localhost.
- **Question Storm** — LLM drafts likely customer questions + answers at build time
  (deployed: Workers AI, no key). At runtime they answer instantly without any AI call.
  Manual Q&A entries always available.
- **Live-data connectors** (each with a Test button, n8n-style): Cloudflare D1 (external),
  Supabase, Google Sheet (published CSV), generic REST/JSON, Shopify `/products.json`,
  WooCommerce Store API. Keyword-triggered intents answer with **current** prices/stock.
- **LLM providers** — OpenAI-compatible by config: Workers AI (default, no key),
  Gemini, OpenRouter, Groq, Mistral, DeepSeek, OpenAI, Ollama/local. Keys stored
  AES-256-GCM encrypted.
- **n8n-style dashboard** — one-click **Run health check** (D1, embeddings, LLM, WhatsApp,
  every connector, each with status chip + latency), bots, knowledge, live data, providers,
  inbox (conversations + unknown-question learning loop + leads CSV), deploy/embed studio.
- **Widget** — one `<script>` tag, shadow-DOM isolated (cannot clash with site CSS),
  SSE streaming, sources chips, lead form, mobile responsive, accessible.
- **Trial links** — `/chat/{botId}` full-page chat to share with clients before deploying.
- **WhatsApp channel** (optional) — Meta Cloud API webhook on the same Worker.
  Free tier: 1,000 service messages/month per number (Meta pricing, verified).
- **Multi-tenant from day one** — every table carries `bot_id`; one deployment serves all
  your clients; per-bot data export (JSON).

## Quickstart (local — zero credentials)

```bash
npm install
npm run dev          # applies schema to local D1, starts wrangler dev
```

Open **http://localhost:8787/dashboard** → set your admin password → create a bot →
add knowledge → test in the "Try a question" box → copy the embed snippet from Deploy.

Works in **GitHub Codespaces** as-is (devcontainer included: Node 20, auto `npm install`,
port 8787 forwarded). Without any Cloudflare account or API key, embeddings use the
offline hashing fallback (keyword-level matching); deploy to Cloudflare to get real
semantic embeddings + LLM via Workers AI.

## Deploy to Cloudflare (free)

See **[DEPLOY.md](DEPLOY.md)** for the beginner, click-by-click guide. Short version:

```bash
# once, with your token (recipe in DEPLOY.md):
CLOUDFLARE_API_TOKEN=xxx npm run deploy
```

`npm run setup` creates/uses the D1 database, patches `wrangler.toml` (replacing
`SETUP_FILLS_THIS_AUTOMATICALLY`) and applies `schema.sql` — idempotent, safe on every CI
build. Then Workers Builds git-integration auto-deploys on push.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | local schema sync + wrangler dev (no account needed) |
| `npm run setup` | remote D1 create + schema apply + wrangler.toml patch (needs `CLOUDFLARE_API_TOKEN`) |
| `npm run deploy` | setup + `wrangler deploy` |
| `npm run test:unit` | 23 unit tests for the pure-JS core (Node, no Workers) |
| `npm run test:e2e` | 74-assertion curl suite against local wrangler dev (no account needed) |

## Verified free-tier facts this app is designed around

| Resource | Free allocation | Source |
|---|---|---|
| Workers requests | 100,000/day (static asset requests unlimited) | developers.cloudflare.com/workers/platform/limits |
| Workers CPU | 10 ms/request (PBKDF2 tuned to stay inside) | same |
| D1 | 5M rows read/day, 100k rows written/day, 5 GB | developers.cloudflare.com/d1/platform/pricing |
| Workers AI | 10,000 Neurons/day | developers.cloudflare.com/workers-ai/platform/pricing |
| Supabase connector caveat | free projects pause after ~7 days inactivity | supabase.com docs |
| WhatsApp | 1,000 free service messages/month per number; since Oct 1 2026 service messages are charged from the 1,001st (user-initiated within the free tier never charged) | developers.facebook.com/…/whatsapp/pricing |

Full research, architecture and citations: **[SPEC.md](SPEC.md)**.

## Security model (honest summary)

- Admin: PBKDF2-SHA256 (10k iterations — tuned for the 10 ms CPU budget), failed-login
  lockout keyed per network (10/day, plus a global ceiling) so an attacker cannot lock the
  owner out, session tokens are 256-bit random values stored SHA-256-hashed in D1
  (12 h expiry), SameSite=Strict cookie + Origin checking on admin mutations.
- First run: the admin password can only be created with a one-time setup token
  (generated on first setup and printed to the Worker logs, or set via a SETUP_TOKEN env
  var) — nobody can claim a fresh deployment before the owner (C5).
- Provider API keys and the WhatsApp token/app secret: AES-256-GCM encrypted with a
  per-install random secret stored in D1. This defeats casual database dumps; it is **not**
  a defense against an attacker with full write access to your D1 — for sensitive clients,
  deploy into the client's own Cloudflare account instead (same steps).
- WhatsApp webhook: the Meta app secret is required to enable the channel — every
  delivery is signature-checked against X-Hub-Signature-256 (HMAC-SHA256), forgeries get
  a 401, and senders are capped at 30 messages/day (D7).
- Public endpoints: per-network and per-session daily rate limits (leads are capped per
  network AND per session), parameterized SQL only, widget text always HTML-escaped
  (XSS-safe), sources links restricted to http(s) in the widget and the trial page.
- Dashboard never receives raw keys (masked to `prefix…last4`).

## Repository layout

```
src/            Worker backend (router, cascade, connectors, ingest, auth, llm…)
public/         Static assets: landing, dashboard SPA, widget.js, chat.html, demo/
scripts/        setup.mjs (remote D1 provisioning)
test/           unit.mjs (Node) + e2e.sh (wrangler dev curl suite)
schema.sql      single-source D1 schema (auto-applied at runtime + by setup)
SPEC.md         research + architecture + verified facts + citations
DEPLOY.md       beginner deployment guide (token, GitHub, CI, client flows)
```

MIT licensed. Built to be sold as a service — you keep 100% of the margin, your clients
keep $0/month.
