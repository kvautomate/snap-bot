# Deploying SNAP v2

## 0. Prerequisites

- Node 18+, npm
- A Cloudflare account; an API token with: Account Settings: Read, D1: Edit,
  Workers R2 Storage: Edit, Workers Scripts: Edit, Workers AI: Edit (and
  Vectorize: Edit on paid accounts).
- `npm install` once at the repo root.

## 1. Provision

```bash
CLOUDFLARE_API_TOKEN=… npm run provision
```

Creates `snap-control` + `snap-db` D1 databases and the `snap-files-…` R2
bucket, writes their ids into both `wrangler.toml` files, and prints a fresh
`CONTROL_SECRET`. Try to create the Vectorize index (384 dims, cosine); on the
free plan this is skipped and the D1 exact-cosine store stays active — re-run
the index creation on a paid account any time and add the binding.

## 2. Secrets

```bash
cd packages/control
npx wrangler secret put CONTROL_SECRET      # printed by provision (base64)
npx wrangler secret put CONTROL_PUBLIC_URL  # https://snap-control.<sub>.workers.dev
```

## 3. Deploy

```bash
npx wrangler deploy --config packages/control/wrangler.toml    # dashboard + deploy service
npx wrangler deploy --config packages/runtime/wrangler.toml    # optional: a self-hosted trial runtime
```

The dashboard lives on the control Worker (`/`), served by the free static
asset layer. Sign up → you get a personal workspace with a join code (share it
to add team members after they sign up).

## 4. The bot lifecycle

1. **Create bot** (Bots page) — starts as a draft with the Support-bot preset
   flow (refusal → live data → FAQ → hybrid retrieval → LLM → handoff).
2. **Deploy tab** — paste an API token from the TARGET account:
   - trials: your own token;
   - clients: the client creates a token in their dashboard with the scopes
     shown on the page (Workers Scripts: Edit, D1: Edit, Workers R2 Storage:
     Edit, Workers KV Storage: Edit, Account Settings: Read — no zone perms)
     and pastes it to you (or you do it together).
   The deploy service verifies the token, creates D1 + R2 (+ Vectorize on
   paid), applies the schema, uploads the runtime Worker with bindings and
   secrets, ensures the workers.dev subdomain, health-checks, and returns:
   runtime URL, embed snippet, chat page URL, webhook URLs per channel.
3. **Knowledge tab** — upload files (PDF via Workers AI toMarkdown in the
   background; DOCX/XLSX/CSV/HTML/MD locally), paste text, or crawl
   `https://site` (robots.txt → sitemap → BFS) or a sitemap URL. Scheduled
   re-crawls: Settings → crawl interval + root.
4. **Flow builder** — drag nodes, wire conditions (`refusal`, `liveCount`,
   `stormMatch`, `hasContext`, `topScore`), hit **Run** for a traced debug
   conversation. Restore the preset any time.
5. **Channels** — save secrets per network (a channel stays inactive until
   then), copy the webhook URL into the provider console:
   - WhatsApp: Meta app → callback URL = `…/api/channel/whatsapp`, verify
     token, subscribe to messages. App secret required (HMAC-verified).
   - Telegram: BotFather token; set the webhook with
     `https://api.telegram.org/bot<TOKEN>/setWebhook?url=<…>/api/channel/telegram&secret_token=<same as saved>`
   - Slack: Event Subscriptions → request URL; subscribe to
     `message.channels` + `app_mentions`; save signing secret + bot token.
   - Discord: Developer portal → Interactions Endpoint URL; save the public key.
   - Messenger: Meta app → webhook + verify token; page token + app secret.
6. **Data tools** — add connections (Postgres/MySQL via nodejs_compat TCP,
   MongoDB via Atlas Data API, D1 via REST, Supabase, sheets, stores, REST).
   Write named queries with descriptions → they become tools the AI calls by
   name (function calling, max 3 calls/message). SQL connections: set the
   table allow-list; NL→SQL runs guarded SELECTs only.
7. **Analytics** — usage rollups (daily cron pull + HMAC-verified push),
   conversations, the unknown-questions learning loop (draft with LLM →
   promote to FAQ), leads CSV, and the 25-question benchmark.

## 5. Quality protocol

The benchmark (Analytics tab, or `POST /api/admin/bots/:id/benchmark`) runs
the v1 25-question protocol: paraphrases, multi-part questions, out-of-scope
traps. Pass bar: **≥80% in-scope correct, 100% refusal on traps**. Locally (no
Workers AI) the hashing embedder scores low in-scope — that is the documented
keyword-fallback mode; deploy and re-run with real embeddings.

## 6. Free-tier notes (plan §4.8)

| Constraint | Free | Paid (client, USD 5/mo) |
|---|---|---|
| CPU per request | 10 ms (parsing happens in Workflows steps / toMarkdown) | 30 s default |
| Workflow steps | 3,000/day | 500,000/mo |
| Workers AI Neurons | 10,000/day (embeddings/OCR) | larger + usage pricing |
| Vectorize | 5M stored dims/mo (shared index) | 10M included |
| R2 | 10 GB-month | 10 GB included, then cents |

The dashboard's Deploy summary states the account plan; put production client
bots on their own Workers Paid account.

## 7. Redeploy / uninstall

- Redeploy (Deploy tab) re-uploads the runtime bundle after code updates.
- Uninstall removes the Worker; **Uninstall + purge** also deletes the created
  D1/R2/Vectorize resources (typed confirmation; the audit log records it).

## 8. Troubleshooting

- `CONTROL_SECRET is not set` — step 2 skipped.
- Deploy health check "no response yet" — workers.dev subdomains can take a
  minute; re-run Health check.
- File stuck in "uploaded" — the workflow engine is unavailable (local dev);
  the route falls back to synchronous extraction automatically for small
  files. In production instances run in the background.
- Telegram webhook inactive — save the bot token in Channels first, then set
  the webhook with the same secret token you saved.
- Embedding backend changed (dims mismatch) — Knowledge → Reindex all.
