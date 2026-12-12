# SNAP — Deployment Guide (beginner-friendly)

You never need to write code. Three scenarios:

| Goal | Path | Time |
|---|---|---|
| Try it on your computer / GitHub Codespaces | §1 | 3 min |
| Deploy to YOUR Cloudflare account (serve clients from it) | §2 | 15 min |
| Deploy to a CLIENT's Cloudflare account | §2 with their account | +15 min |

---

## §1 · Run locally (works instantly, no accounts)

**On your machine** (Node 18+ installed):
```bash
npm install
npm run dev
```
Open **http://localhost:8787/dashboard** — done.

**In GitHub Codespaces:** open this repo → green **Code** button → **Codespaces** →
**Create codespace**. The included devcontainer auto-installs dependencies and forwards
port 8787. Then in the terminal: `npm run dev` → click the forwarded-port popup.

What works offline (zero keys): everything except L3 synthesis — embeddings use the
built-in offline hashing fallback, so FAQ (L1) and knowledge excerpts (L2) answer
correctly. For the full experience locally, add any free provider under
**LLM Providers** (Groq / Gemini / OpenRouter presets included). Deployed to Cloudflare,
the built-in Workers AI needs no key at all.

## §2 · Deploy to Cloudflare (free plan, no card)

### Step A — Create the account
Go to **dash.cloudflare.com** → Sign up → verify email.

### Step B — Create the API token
1. Dashboard → click the **person icon** (top right) → **My Profile** → **API Tokens** →
   **Create Token**.
2. Use the template **"Edit Cloudflare Workers"** → **Use template**.
3. Click **+ Add more** and add: `Account · D1 · Edit` (needed to create the database)
   and `Account · Workers AI · Edit` if it is not already in the list.
4. **Continue to summary → Create Token → COPY IT NOW** (shown only once). Store it in
   a password manager. Never commit it to the repo and never paste it in a public chat.

### Step C — Deploy (pick ONE)

**C1 — From your computer (recommended first time):**
```bash
# macOS / Linux
export CLOUDFLARE_API_TOKEN="paste-token-here"
npm run deploy
# Windows PowerShell:
# $env:CLOUDFLARE_API_TOKEN="paste-token-here"; npm run deploy
```
`npm run deploy` runs `scripts/setup.mjs` (creates/reuses the D1 database, patches
`wrangler.toml`, applies the schema) then `wrangler deploy`. It prints your URL:
`https://snap-chatbot.<your-subdomain>.workers.dev`. **Commit the patched wrangler.toml**
afterwards so CI builds don't need setup again (they re-run it harmlessly anyway).

**C2 — Fully automatic via GitHub (Workers Builds):**
1. Push this repo to GitHub (new repo → upload files or `git push`).
2. Cloudflare dashboard → **Workers & Pages** → **Create** → **Workers** →
   **Import a repository** → connect GitHub → select the repo.
3. Build settings: **Deploy command** = `npm run deploy`, and add **build environment
   variables** `CLOUDFLARE_API_TOKEN` and (if your token sees multiple accounts)
   `CLOUDFLARE_ACCOUNT_ID`.
4. Save & deploy. Every `git push` now deploys automatically.
   ⚠️ Exact UI labels change occasionally — the *principle*: git-connected Worker +
   `npm run deploy` + the two build variables.

### Step D — First-run checklist (10 items, in order)
1. Open `https://snap-chatbot.<subdomain>.workers.dev/dashboard` → set the admin password.
   The first password also asks for a **setup token** (one-time first-run protection).
   Getting it, beginner-friendly — pick ONE of these two ways:
   - **Way A (recommended): set it yourself.** Cloudflare dashboard → Workers & Pages →
     your `snap-chatbot` Worker → **Settings → Variables and Secrets → Add** → type
     "Secret" (or "Text"), name it exactly `SETUP_TOKEN`, value = any long random string
     (your password manager can generate one). Wait a few seconds for the redeploy,
     then paste that same value into the dashboard's setup-token field. You can delete
     the variable afterwards; it is only read during setup.
   - **Way B: read it from the logs.** On your computer run `npx wrangler tail --format pretty`,
     then in the dashboard click "Set password and start" once (without a token). The
     token is printed to the terminal as `SNAP SETUP TOKEN: …` — copy it, paste it, submit again.
     (Locally under `wrangler dev` the token appears directly in your terminal.)
2. Home → **Run health check** → D1 green, Embeddings green ("Workers AI"), LLM green.
3. **Bots** → create your first bot.
4. **Knowledge** → paste a document (or crawl your client's FAQ page) → note the chunk
   count and backend.
5. Knowledge → **Question Storm → Generate with LLM** (8 questions) → review → they're
   saved. Add important Q&A manually too.
6. **Try a question** box → ask something from the doc → verify the layer badge (L1/L2/L3).
7. **Live Data** → add Shopify / WooCommerce / Sheet / REST / Supabase / D1 connector →
   **Test now** → green chip. Wire keywords to it in the "live intents" editor below.
8. **Inbox** → see the conversation log; unknown questions appear after real visitors.
9. **Deploy** → copy the embed snippet → paste into any test page (or the built-in
   **demo page** at `/demo/`) → chat bubble appears → ask + verify.
10. **Deploy** → copy the **trial link** (`/chat/{botId}`) → send it to your client.

## §3 · Client delivery flows

**Flow 1 — Trial / serve from YOUR account (default):** add the client as a bot in your
dashboard, ingest their docs, send them (a) the embed snippet and (b) the trial link.
Disclose in writing that the bot runs on your infrastructure with one-click data export.
Their data lives in your D1 — per-bot export exists; deletion removes everything.

**Flow 2 — Client's own Cloudflare account ("they own it"):** repeat Steps A–D logged
into THEIR account (they create the token, or invite you as an account member). Same
repo, same guide, ~30 minutes. You keep only the build fee; their data and quotas are
theirs. Best for privacy-sensitive clients.

**Flow 3 — WhatsApp (Premium):** Deploy page → WhatsApp section → enter Meta
phone-number ID, your chosen verify token, Meta access token, the **Meta app secret**
(App Settings → Basic — it makes the webhook reject forged deliveries), and the answering
bot → Save (blank fields keep their saved values). In Meta's portal: WhatsApp →
Configuration → Webhook: callback URL
`https://YOUR-WORKER.workers.dev/api/whatsapp`, verify token as above, subscribe to the
**messages** field. Cost note (verified): per-message pricing since Jul 2025; **1,000
free service messages/month per number**, charged from the 1,001st service message;
business verification can take days — quote the client a setup window.

## §4 · Troubleshooting

| Symptom | Cause → fix |
|---|---|
| `npm run deploy`: asks for token / errors about `SETUP_FILLS_THIS_AUTOMATICALLY` | Token env var missing in that terminal — re-export it, or see the printed instructions in scripts/setup.mjs |
| First sign-in asks for a **setup token** | One-time first-run protection (C5): the token is printed to the Worker logs on the first setup attempt — `npx wrangler tail` in production, the `wrangler dev` terminal locally — or set a `SETUP_TOKEN` env var and paste its value |
| Deploy warns `d1_databases … is not inherited by environments` | Your wrangler.toml is older than this version — the production environment must re-declare the D1 database (already fixed in this repo; don't remove the `[[env.production.d1_databases]]` block) |
| Deploy: `Authentication error [code: 10000]` | Token missing a permission → redo Step B (must include D1 Edit) |
| `Token can access multiple accounts` | Set `CLOUDFLARE_ACCOUNT_ID` (setup.mjs lists the candidates) |
| Health: LLM red on localhost with a friendly explanation | Expected — Workers AI needs deployment; the message tells you to add a free provider (Groq/Gemini) for local L3, and "Generate with LLM" shows the same guidance |
| Health: Embeddings says "offline fallback (hashing)" | You're local OR Workers AI was unreachable — deploy, or it auto-retries within 10 min |
| Bot says "I'm at capacity right now" (deployed) | Daily Workers AI Neuron quota used up — resets 00:00 UTC; FAQ/live answers still work, or reduce L3 usage (see SPEC §3 mitigation ladder) |
| WhatsApp webhook replies 401 in Meta logs | Either no app secret is saved (the webhook is inactive until you save it — required) or a signature mismatch — re-paste the Meta app secret on the Deploy page (blank field keeps the saved one) |
| Ingest huge file times out | Split it — per-request limits are intentional (free-tier CPU); the dashboard loops automatically |
| Widget bubble doesn't appear on a site | Platform blocks scripts (Wix free / WordPress.com free / Squarespace Personal) → use an iframe pointing at the trial link, or that client upgrades |
| 429 "Daily message limit" | Working as intended (30/session, 120/IP per day; leads: 5/session, 10/IP; WhatsApp: 30/sender) — adjustable per deployment in `src/ratelimit.js` |
| 429 on admin sign-in from your network | Failed-login lockout is per network (10 failed tries/day, C4) — sign in from your usual network, or wait for the daily reset |
| Connector test fails after working | Supabase project paused (~7 days idle) → press "Test now" on the Live Data page (each manual test pings the API and resets the pause timer — nothing runs automatically), or move that data into D1 |
| REST connector returns an error with quotes in the question | Fixed in this version (the `{q}` substitution is JSON-escaped); make sure the template references `{q}` inside a JSON string value |

## §5 · Weekly maintenance ritual (your retainer, 15 minutes)

1. Home → **Run health check** → all required green.
2. **Inbox → Unknown questions** → draft + save real answers as FAQs (bot learns).
3. **Inbox → Leads** → export CSV → send the client a mini-report.
4. Glance at Home usage counters. Done.

---

Verified facts and their sources: see `SPEC.md` §2. Items marked ⚠️ there are explicitly
unverified — confirm them when you reach that step.
