# SNAP — post-review fix changelog

Every finding from the pre-release review (`SNAP-prerelease-review` report) that is
applied in this version, with its location. All 16 findings are closed.

## P0 — blocker

- **F-01 Production deploy lost the D1 binding** — `wrangler.toml` (new
  `[[env.production.d1_databases]]` block) and `scripts/setup.mjs` (marker patching now
  uses `replaceAll`, since the marker appears twice). Verified with
  `wrangler deploy --env production --dry-run`: bindings are now `env.DB (snap-db)`,
  `env.AI`, `env.ASSETS`, no warnings.

## P1 — must fix

- **F-02 WhatsApp webhook accepted forged deliveries** — `src/routes/whatsapp.js` now
  verifies `X-Hub-Signature-256` (HMAC-SHA256 with the Meta app secret, timing-safe
  compare) whenever the app secret is configured, rejecting forgeries with 401. The app
  secret is stored AES-256-GCM encrypted (`settings.wa_app_secret_enc`). New "Meta app
  secret" field on Deploy → WhatsApp (kept blank = keep saved value).
- **F-03 Blank WhatsApp fields silently wiped saved values** — `src/routes/admin.js`
  `whatsappSet` now patches `numberId`/`verifyToken`/`appSecret`/`token` only when
  non-empty (matching the "saved — leave blank to keep" placeholders); `whatsappGet`
  reports `appSecretSet`; `whatsappClear` also resets the app secret. The Deploy form
  (`public/dashboard/pages.js`) sends only non-empty secret fields.
- **F-04 Reindex never re-embedded Question Storm entries** — `src/ingest.js`
  `reindexStep` now re-embeds storm `qvec` vectors in the same bounded batches as chunks
  and reports `chunks`/`storm` sub-counts; `botPatch` (`src/routes/admin.js`) invalidates
  both caches when the embedding backend changes. Layer L1 keeps working after a backend
  switch. Knowledge-page copy and the reindex progress text now say so
  (`public/dashboard/pages.js`), as does the Bot settings hint (`public/dashboard/app.js`).
- **F-05 Storm generation embedded with the wrong backend** — `generateStorm`
  (`src/ingest.js`) now receives the bot's resolved embedding `providerRow` (threaded
  through `stormCreate` in `src/routes/admin.js`) and embeds questions with it, same as
  manual Q&A entries.

## P2 — should fix

- **F-06 Lead spam + unbounded `limits` growth** — `src/routes/chat.js` adds a per-IP
  lead cap (`LIMITS.leadsPerIp = 10/day` in `src/ratelimit.js`) on top of the per-session
  cap, and both public chat and lead endpoints run the new `pruneStale()` housekeeping
  (~2% of calls; deletes stale `limits` rows, expired `sessions`, `usage` older than
  90 days). Also called from the WhatsApp webhook.
- **F-07 Raw TypeErrors on localhost** — `src/llm.js` guards `chatOnce`/`streamTokens`/
  `testWorkersAI` with a friendly 400 message when the Workers AI binding is absent
  ("Workers AI is only available on a deployed Worker…"), so the health chip and
  Knowledge → "Generate with LLM" show guidance instead of jargon; the dashboard
  (`public/dashboard/helpers.js`) now appends the server's `detail` to error toasts.
- **F-08 Overstated docs** — SPEC §3/§5 and the Bot-settings hint now say reindex covers
  chunks AND storm; SPEC §3 explains the quota-exhaustion degradation honestly (see F-12).
- **F-09 Trial page missing URL allow-list** — `public/chat.html` `renderSources` now
  restricts links to `http(s)` (mirrors `widget.js`), and the bot-info fetch got an
  error handler.
- **F-10 Connector robustness** — `src/connectors.js`: the REST POST body substitutes
  `{q}` JSON-escaped (quotes in a question no longer break the body); the external-D1
  connector validates table/column identifiers (`sqlIdent`) before interpolating them
  (values were already parameterized).
- **F-11 Health-check WhatsApp contradiction** — `src/routes/admin.js` `health` shows
  "Configured" only when token AND verify token exist (red chip now says "Not configured").
- **F-12 Misleading quota-exhaustion behavior** — `src/cascade.js` distinguishes a
  temporary Workers AI capacity outage (hash-fallback dims mismatch against a real
  embedding store) from a genuine backend change: visitors now hear "I'm at capacity…
  resets at midnight UTC" instead of being told to reindex. Documented in SPEC §3 and
  DEPLOY troubleshooting.
- **F-13 Shopify only searched the first 100 products** — `src/connectors.js` `shopify`
  query follows up to 3 pages of `/products.json` (stops early on match or last page).

## P3 — polish

- **F-14 Widget fullscreen on phones** — `public/widget.js` applies the existing
  `.panel.full` CSS below 480 px (previously dead code).
- **F-15 Duplicated "(optional)"** — Home checklist step text fixed
  (`public/dashboard/app.js`); the phone-number field also gained the keep-if-blank
  placeholder for consistency.
- **F-16 Negative numbers mangled in CSV export** — `src/util.js` `csvCell` no longer
  prefixes an apostrophe to values starting with `-` (formula-injection guard kept for
  `=`, `+`, `@`, tab, CR, which are the real vectors).

## Docs

- README: WhatsApp allowance nuance; security summary rewritten (webhook signature,
  lead caps, correct session-token wording).
- SPEC: capacity table recomputed (678,333 reads / 3,001 writes / 9,029 Neurons / 1.11×
  headroom at 20% L3; ~45 clients possible at 10%); WhatsApp row nuance; security model
  updated for all new safeguards.
- DEPLOY: WhatsApp flow includes the app secret step; troubleshooting rows for the
  environment-inheritance warning, capacity message, webhook 401, and REST escaping.

## Re-verification after these fixes

- `npm run test:unit` — 23/23 PASS (15 original + 8 added across review rounds)
- `npm run test:e2e` — 74/74 PASS (local wrangler dev, fresh D1; counts kept current across review rounds)
- `npx wrangler deploy --env production --dry-run` — clean: `env.DB (snap-db)`, `env.AI`,
  `env.ASSETS`, no warnings
- Live probes: forged WhatsApp delivery → 401 when app secret set (200 when unset);
  blank verify-token save keeps the stored value; storm generation without a local LLM
  returns the friendly guidance; lead cap rejects the 11th lead from one IP.

## Addendum — fixes applied by the builder while verifying this changelog

- **R-01 Reindex could never finish on large libraries (regression risk in F-04's
  rewrite).** `reindexStep` re-selected rows from id 1 on every dashboard loop
  iteration; with more than 25 batches (800 chunks, or 800 chunks + any storm rows) the
  storm loop starved and `remaining` never reached 0 — the dashboard spun forever while
  re-embedding the same head rows each call. Now pages with a row-id cursor
  (`nextAfter` returned and passed back by the dashboard, `src/ingest.js` +
  `src/routes/admin.js` + `public/dashboard/pages.js`), with exact COUNT-based
  `remaining`. Small libraries behave exactly as before (one call).
- **R-02 CSV export dropped the `-` formula guard.** F-16 removed `-` from the
  injection guard to protect negative numbers, but a leading `-` is an OWASP DDE
  vector (`-2+3+cmd|…`). `csvCell` (`src/util.js`) now prefixes only when the cell is
  NOT a plain negative number — `-3.50` and `-2547…` stay intact, DDE payloads are
  still neutralized. Unit test extended with more assertions (15 tests total).

## Addendum 2 — second review round (all 22 findings applied)

Verified line-by-line against the code: every finding was genuine. All were
implemented, each with a test where mechanically possible (unit: 22 passing,
e2e: 60 passing). References are `file:line` in this version.

**A. Data integrity**
- A1 `src/ingest.js:151` `backendCompatError` + `storeDims` — ingest, storm add
  and storm generation abort (409) when the embedding backend's dims differ from
  the bot's store (hash fallback over a real store = silent corruption; retrieval
  scores mixed-dims stores wrongly via `dotInt8`). `src/ingest.js:248-287` reindex
  refuses a hash downgrade and any mid-run dims change before writing each batch.
  A *deliberate* "offline hashing" provider choice is not treated as a fallback.
- A2 `src/retrieval.js:44` `keywordAnswer` + `src/cascade.js:183` — on a dims
  mismatch the engine now answers from keyword overlap (storm ≥2 tokens → L1,
  chunks ≥1 → L2, backend "keyword-fallback"); the "at capacity" handoff only
  when keyword search finds nothing.

**B. Live data**
- B3 `src/util.js:189,198` `contentTokens`/`searchTerms` strip the matched intent
  keyword + stopwords; `src/connectors.js:211-324` all six connectors match on
  the remaining tokens (D1 OR-LIKE, Supabase `or=ilike`, gsheet/rest/shopify any-
  token, WooCommerce word search). `src/cascade.js:109` passes the terms.
  e2e: "how much is the price of sourdough bread" now matches "Sourdough Bread".

**C. Admin / auth**
- C4 `src/auth.js:22,130` — lockout keyed per client IP (10 failed/day) + global
  ceiling 100/day; `src/routes/admin.js:75` passes the IP. e2e proves an attacker
  IP is blocked while the owner's network still signs in.
- C5 `src/auth.js:60` — first admin password requires a one-time setup token
  (generated on first attempt, printed to Worker logs; or SETUP_TOKEN env var),
  single-use, timing-safe compare. `src/routes/admin.js:67` + setup screen field
  (`public/dashboard/app.js:35`); documented in DEPLOY troubleshooting.
- C6 `src/routes/admin.js:320` `stormDraft` — drafts via the LLM over top-k
  chunks with a NEEDS_CONTEXT prompt; empty draft + reason when no LLM/context;
  the handoff text can never become a draft. Dashboard shows the reason
  (`public/dashboard/pages.js`, draft button handler).

**D. WhatsApp**
- D7 `src/routes/whatsapp.js:59` — no app secret configured → webhook inactive
  (401); signature always enforced. Per-sender cap `LIMITS.waPerSender = 30`
  (`src/ratelimit.js:13`, applied at `src/routes/whatsapp.js:95`). Deploy form
  marks the app secret required and blocks token-only saves
  (`public/dashboard/pages.js:580`); health/configured states updated
  (`src/routes/admin.js:556`).

**E. Scale / retention**
- E8 `schema.sql:22` index `idx_messages_unknown (bot_id, layer, role, promoted)`;
  `src/routes/admin.js:95` botsList counts cached 60s, invalidated by every count-
  changing handler.
- E9 `src/ratelimit.js:45,54` — sampled housekeeping also purges messages/
  conversations older than `retention_days` (default 180, min 7); admin settings
  routes + "Purge now" (`src/routes/admin.js:682,687,705`, `src/index.js:88-90`,
  `public/dashboard/pages.js:382-405`).
- E10 `src/ingest.js:16,160` — per-bot chunk cap (1000) with a clear error;
  `chunkText` grew a `maxPieces` param so truncation is detected before capping
  (`src/ingest.js:57`).

**F. Public surfaces**
- F11 `public/widget.js:82` `.panel[hidden]{display:none}` (display:flex was
  overriding the attribute — the closed panel stayed in the a11y tree); lead
  inputs labelled; the visitor's unanswered question is sent with the lead
  (`public/widget.js:156,209-211,301`; same fix in `public/chat.html:109,123`).
- F12 `src/routes/chat.js:30` — `Cache-Control: public, max-age=300` on bot info.
- F13 `src/ingest.js:192` — the truncation note is no longer embedded/stored as
  a chunk; the response carries `truncated` and the dashboard shows it.
- F14 `schema.sql:30-32` — the workers-ai provider seeds only while the providers
  table is empty (was INSERT OR IGNORE → re-created after deletion).
- F15 `src/embeddings.js:157` — a bot set to "Workers AI only" honors
  `embedding_model` (e.g. @cf/baai/bge-m3, multilingual); auto mode keeps the
  default; Bot-settings hint updated (`public/dashboard/app.js:304`).

**G. Dashboard / health**
- G16 `src/auth.js:203` — AES key cached per isolate (60s) — decryptSecret no
  longer does a D1 read per call; health items carry `degraded` and the
  dashboard renders an amber chip when deployed-but-hash (`src/routes/admin.js:518,535`,
  `public/dashboard/helpers.js:47`, `public/dashboard/app.js:185`).
- G17 toast gets role/aria-live (`public/dashboard/helpers.js:41`), ingest note
  aria-live, 375px layout verified (sidebar collapses ≤860px, grid ≤700px, all
  tables scroll inside `.tblwrap`, rows wrap).

**H. Docs**
- H18 the crawler now follows up to 20 same-domain pages breadth-first
  (`src/ingest.js:15,113` — `extractLinks` existed but was dead code; README
  already claimed it); per-chunk URLs kept for citations; README wording states
  the bound.
- H19 "health check keeps Supabase awake" overclaims removed (manual-only
  wording) in `src/connectors.js`, SPEC §3, DEPLOY §4.
- H20 bot-export note no longer implies an import route (`src/routes/admin.js:209`).
- H21 FIXES.md test count corrected; README counts now match (22 unit / 60 e2e).

**I. Verification (re-run after every group)**
- `npm run test:unit` — 22/22 PASS (7 new tests: searchTerms, contentTokens,
  backendCompatError, chunkCapError, keywordAnswer, workers-ai model passthrough,
  schema seed guard)
- `npm run test:e2e` — 60/60 PASS (new: C5 token flow incl. wrong-token, C4
  lockout + owner-unaffected, B3 sourdough live match, C6 draft, D7 webhook
  401/401/200 + GET handshake, E9 retention get/set/min-guard/purge, F12 header,
  F13 truncation flag + no note chunk)
- `npx wrangler deploy --env production --dry-run` — clean: `env.DB (snap-db)`,
  `env.AI`, `env.ASSETS`, zero warnings.

## Addendum 3 — third review round (5 findings applied)

All five verified against the code first; all genuine, all fixed with tests.

1. **Setup-time encryption secret** (`src/auth.js:67`): `setupAdmin` now calls
   `initSettings()` so the per-install `app_secret` exists the moment setup
   succeeds — previously it was only created inside `login()`, so a save made
   with the setup session (the normal first-run flow, no login in between) hit
   `aesKey()` → hard 500 "Installation secret missing". `src/auth.js:212`:
   `aesKey()` now self-heals (fresh `INSERT OR IGNORE` + re-read) instead of 500.
   e2e (`test/e2e.sh:96`): provider API-key save AND WhatsApp token save with the
   setup cookie, before any login → 200; also asserts the key is never echoed.

2. **Unstripped-token retry** (`src/connectors.js:334`): if the stripped-keyword
   search returns zero rows and the raw tokens differ, `connectorQuery` retries
   once with the unstripped tokens — a keyword that IS a product name
   ("croissant" stripped from "croissants" leaves only ["stock"]) still finds
   the product row. Unit test (`test/unit.mjs:153`) pins the exact token
   condition; e2e (`test/e2e.sh:236`) runs the croissant live-data question.

3. **Dashboard a11y** (`public/dashboard/app.js:78,103,171`,
   `public/dashboard/pages.js:45,372,383`): sidebar nav labeled + `aria-current`
   on the active link, `aria-live="polite"` on the health/status chips container,
   `role="tablist"` + `role="tab"` + `aria-selected` on the Knowledge source tabs
   and Inbox view tabs (kept in sync in the click handlers), labeled Inbox search.
   Widget icon buttons were already labeled (fab / close / send / panel dialog).
   e2e asserts the served assets contain the attributes (`test/e2e.sh:68`).

4. **Test counts consistent** across README (23 unit / 74 e2e), SPEC §8
   (23/23, 74/74) and FIXES.md re-verification record.

5. **DEPLOY.md** (`DEPLOY.md:73-83`): beginner step for the setup token with two
   concrete paths — (A) set a `SETUP_TOKEN` secret in Workers → Settings →
   Variables and Secrets, or (B) run `npx wrangler tail --format pretty` and read
   the printed `SNAP SETUP TOKEN`.

**Verification:** `npm run test:unit` — 23/23 PASS (new: retry token condition);
`npm run test:e2e` — 74/74 PASS (new: pre-login encryption saves, croissant
retry, 8 a11y assertions); `npx wrangler deploy --env production --dry-run` —
clean, `env.DB` / `env.AI` / `env.ASSETS` all bound, zero warnings.
