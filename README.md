# SNAP v2 — chatbot platform for Cloudflare Workers

Multi-channel, deploy-anywhere chatbot platform: ingest unlimited documents and
websites, answer with grounded hybrid retrieval, run flows on a visual canvas,
connect live databases, and push each bot into **its own Cloudflare account**
(one API token paste — the platform returns the embed link and webhook URLs).

Everything runs on Cloudflare Workers; the **free plan is the default runtime**,
and each client's production deployment rides on **their own** Workers Paid
account (USD 5/month, paid by the client — plan §4.8).

```
packages/
  shared/     pure logic (chunker, flow schema + executor, sqlguard, connectors,
              channel kit, docx/xlsx/html extraction, embeddings, providers)
  runtime/    the tenant Worker: public chat API (SSE), 5 channel webhooks,
              admin API, R2 uploads + extraction, Workflows (ingest/crawl),
              Vectorize + D1 dual retrieval, conversation memory, DB tools,
              widget + chat page (public/)
  control/    the platform owner's Worker: accounts, workspaces, deploy service
              (client-account deployments via scoped API tokens), runtime proxy,
              usage rollups, and the dashboard SPA (public/)
  dashboard/  React + Vite SPA: bots, knowledge (upload/crawl), flow builder
              (React Flow), channels, data tools, deploy, analytics, settings
tests/        73 vitest tests over all core logic
scripts/      provision.mjs (one-shot setup), build-runtime-bundle.mjs, checks
```

## Verified end to end (this build)

| Verified locally | How |
|---|---|
| 73/73 unit tests | `npm test` — chunker, flow executor (all Cascade paths), condition parser, sqlguard, channels shaping, DOCX/XLSX extraction, hybrid fusion, provider dialects |
| Runtime boots + answers | `wrangler dev`: create bot → ingest text/DOCX → hybrid retrieval → verbatim/LLM fallback → SSE chat → refusal list → handoff+lead → benchmark |
| File ingestion | DOCX extracted (`local:docx`), PDFs route to Workers AI `toMarkdown` in production |
| Control plane | signup → workspace → bot draft → deployments list → dashboard assets + SPA routes |
| Abuse guards | per-IP/session chat caps, per-sender channel caps, unsigned webhooks rejected 401, single-statement read-only SQL with allow-lists |

Not runnable in a sandbox (needs a real Cloudflare account): the deploy
service's live REST calls, Vectorize, Workers AI/`toMarkdown`, live channel
webhooks, TCP databases. All of these ship with unit-tested shaping logic and
documented degradation paths — see DEPLOY.md.

## Quickstart

```bash
npm install

# 1. provision (creates D1s + R2 bucket, writes wrangler.toml ids, prints secrets)
CLOUDFLARE_API_TOKEN=… npm run provision

# 2. set control secrets (values printed by provision)
cd packages/control
npx wrangler secret put CONTROL_SECRET      # AES key for client tokens
npx wrangler secret put CONTROL_PUBLIC_URL  # dashboard origin

# 3. deploy both workers
npx wrangler deploy --config packages/control/wrangler.toml
npx wrangler deploy --config packages/runtime/wrangler.toml   # optional trial runtime

# 4. open the dashboard, sign up, create a bot, Deploy tab → paste token → Deploy
```

Local development (no Cloudflare account needed for the runtime):

```bash
npm run dev:runtime    # wrangler dev on :8787 — no AI → hashing embedder, sync ingest
npm run dev:dashboard  # vite dev server proxying /api to :8787
npm test               # vitest
npm run build          # dashboard build + runtime bundle + syntax checks
```

## Security model (honest notes)

- Client API tokens and runtime admin tokens: AES-256-GCM at rest, never
  displayed again; least-privilege scopes listed in the dashboard (§4.7).
- Channel webhooks are inactive until their secrets are saved; every delivery
  is signature-verified (WhatsApp/Messenger HMAC, Slack signing, Discord
  Ed25519, Telegram secret token).
- Database access: named queries (parameterized) or guarded NL→SQL — single
  SELECT, table allow-list, enforced LIMIT, comments/DDL rejected. Provision a
  read-only role; the guard is the second layer, not the first.
- The admin password/secrets encryption protects against casual database
  dumps, not against an attacker with full D1 write access (same disclosure
  as v1 — isolation comes from per-client accounts).

## Where things live

| Feature | File |
|---|---|
| Flow schema, node catalog, condition language, Cascade preset | `packages/shared/src/flows.js` |
| Flow executor (pure, traced) | `packages/shared/src/executor.js` |
| Extraction (toMarkdown / docx / xlsx / csv / html) | `packages/runtime/src/extract.js` |
| Ingest pipeline + storm + reindex | `packages/runtime/src/ingest-core.js` |
| Vectorize + D1 dual store + FTS hybrid | `packages/runtime/src/store.js`, `shared/src/retrieval.js` |
| Sitemap-first crawler | `packages/runtime/src/crawl-core.js` |
| Workflows (Ingest/Crawl) + local shim | `packages/runtime/src/workflows.js`, `wf-base.js` |
| Conversation memory + rolling summary | `packages/runtime/src/memory.js` |
| DB tools + function-calling loop | `packages/runtime/src/tools-runtime.js` |
| Answer pipeline (flow ↔ runtime bridge, SSE) | `packages/runtime/src/answer.js` |
| Deploy service (client-account deployments) | `packages/control/src/routes/deploy.js` |
| Runtime proxy + usage rollups | `packages/control/src/routes/proxy.js` |

See DEPLOY.md for the full walkthrough (self-host, client deploy, channels,
free-tier notes) and docs/BENCHMARK.md for the quality protocol.
