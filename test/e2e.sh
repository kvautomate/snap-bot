#!/usr/bin/env bash
# SNAP — end-to-end test against a local `wrangler dev` server.
# No Cloudflare account needed: D1 runs locally, embeddings fall back to the
# offline hashing backend, LLM layer L3 is simply absent (the suite verifies
# that the Cascade still answers correctly without it).
#
#   npm run test:e2e

set -u
PORT=8787
BASE="http://127.0.0.1:$PORT"
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$DIR")"
PASS=0
FAIL=0
OUT=/tmp/snap-e2e
rm -rf "$OUT" && mkdir -p "$OUT"

say()  { echo "$1"; }
pass() { PASS=$((PASS+1)); say "PASS: $1"; }
fail() { FAIL=$((FAIL+1)); say "FAIL: $1"; }

check_eq() { # name expected actual
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected [$2] got [$3])"; fi
}
contains() { # name needle file
  if grep -q -- "$2" "$3"; then pass "$1"; else fail "$1 — [$2] not found in $(basename "$3")"; fi
}
jget() { # file, python expression over j
  python3 -c "
import json,sys
try:
    j = json.load(open('$1'))
    print($2)
except Exception as e:
    print('JSONERR:'+str(e))
"
}

cd "$ROOT"

# Fresh local D1 state for deterministic results.
rm -rf .wrangler/state

say "Starting wrangler dev on port $PORT…"
CI=true npx wrangler dev --port "$PORT" --ip 127.0.0.1 >"$OUT/wrangler.log" 2>&1 &
WPID=$!
trap 'kill $WPID 2>/dev/null; pkill -f "wrangler dev" 2>/dev/null; pkill -f workerd 2>/dev/null' EXIT

READY=0
for _ in $(seq 1 90); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/" 2>/dev/null || true)
  if [ "$CODE" = "200" ]; then READY=1; break; fi
  sleep 1
done
check_eq "wrangler dev came up" "1" "$READY"
[ "$READY" = "1" ] || { say "Server never became ready — log:"; tail -30 "$OUT/wrangler.log"; exit 1; }

# --- static assets ---
check_eq "landing page 200" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")"
check_eq "dashboard 200" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/dashboard/")"
check_eq "widget.js 200" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/widget.js")"
check_eq "chat page 200" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/chat/anything")"
check_eq "demo page 200" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/demo/")"

# --- a11y surface assertions (issue: aria labels/roles/aria-live) ---
curl -s "$BASE/widget.js" > "$OUT/widget.js"
contains "a11y: widget fab labeled" 'aria-label="Open chat"' "$OUT/widget.js"
contains "a11y: widget panel labeled dialog" 'role="dialog" aria-label="Chat"' "$OUT/widget.js"
contains "a11y: widget log aria-live" 'role="log" aria-live="polite"' "$OUT/widget.js"
curl -s "$BASE/dashboard/app.js" > "$OUT/app.js"
contains "a11y: sidebar nav labeled" 'aria-label="Dashboard sections"' "$OUT/app.js"
contains "a11y: nav marks current page" 'aria-current' "$OUT/app.js"
contains "a11y: health chips aria-live" 'id="health" aria-live="polite"' "$OUT/app.js"
curl -s "$BASE/dashboard/pages.js" > "$OUT/pages.js"
contains "a11y: tab groups have tablist role" 'role="tablist"' "$OUT/pages.js"
contains "a11y: tabs expose selection" 'aria-selected' "$OUT/pages.js"

# --- auth flow (C5: one-time setup token protects the first password) ---
curl -s "$BASE/api/admin/state" > "$OUT/state.json"
contains "state: initialized=false" '"initialized":false' "$OUT/state.json"

# First setup attempt without a token → 400; the token is printed to the logs.
check_eq "setup without token rejected" "400" "$(curl -s -o "$OUT/setup1.json" -w '%{http_code}' -H 'Content-Type: application/json' -d '{"password":"E2eTestPass123"}' "$BASE/api/admin/setup")"
SETUP_TOKEN=""
for _ in $(seq 1 15); do
  SETUP_TOKEN=$(grep -oE 'SNAP SETUP TOKEN: [A-Za-z0-9_-]+' "$OUT/wrangler.log" | head -1 | awk '{print $4}')
  [ -n "$SETUP_TOKEN" ] && break
  sleep 1
done
if [ -n "$SETUP_TOKEN" ]; then pass "setup token generated and printed to logs"; else fail "setup token not found in wrangler.log"; fi
check_eq "wrong token rejected" "400" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"password":"E2eTestPass123","setupToken":"nope"}' "$BASE/api/admin/setup")"
check_eq "setup with token" "200" "$(curl -s -c "$OUT/setupcookies.txt" -o "$OUT/setup.json" -w '%{http_code}' -H 'Content-Type: application/json' -d "{\"password\":\"E2eTestPass123\",\"setupToken\":\"$SETUP_TOKEN\"}" "$BASE/api/admin/setup")"
contains "setup ok" '"ok":true' "$OUT/setup.json"

# --- first-run encryption: saves made with the setup session, BEFORE any login ---
# Regression for the "app_secret only created on login" gap: setupAdmin must
# initialize the encryption secret itself, and aesKey must self-heal if missing.
PROV_CODE=$(curl -s -b "$OUT/setupcookies.txt" -o "$OUT/prov-setup.json" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"kind":"openai","label":"Groq","base_url":"https://api.groq.com/openai/v1","model":"llama-3.1-8b-instant","apiKey":"gsk_e2e_dummy_0000000000000000000000"}' \
  "$BASE/api/admin/providers")
check_eq "provider API key saved right after setup (no login)" "200" "$PROV_CODE"
if grep -q "gsk_e2e_dummy" "$OUT/prov-setup.json"; then fail "provider key echoed back to client"; else pass "provider key masked (not echoed)"; fi
WA_CODE=$(curl -s -b "$OUT/setupcookies.txt" -o "$OUT/wa-setup.json" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"numberId":"111111111111111","verifyToken":"e2e-verify","token":"e2e-token","appSecret":"e2e-app-secret"}' \
  "$BASE/api/admin/whatsapp")
check_eq "WhatsApp token saved right after setup (no login)" "200" "$WA_CODE"

check_eq "wrong password rejected" "401" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"password":"wrongpass"}' "$BASE/api/admin/login")"

check_eq "login" "200" "$(curl -s -c "$OUT/cookies.txt" -o "$OUT/login.json" -w '%{http_code}' -H 'Content-Type: application/json' -d '{"password":"E2eTestPass123"}' "$BASE/api/admin/login")"
contains "login ok" '"ok":true' "$OUT/login.json"

check_eq "admin without session blocked" "401" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/admin/bots")"

# --- C4: failed-login lockout is per network, not global ---
for _ in $(seq 1 10); do
  curl -s -o /dev/null -H 'Content-Type: application/json' -H 'CF-Connecting-IP: 203.0.113.66' -d '{"password":"wrongpass"}' "$BASE/api/admin/login"
done
check_eq "C4: attacker IP locked after 10 failures" "429" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'CF-Connecting-IP: 203.0.113.66' -d '{"password":"wrongpass"}' "$BASE/api/admin/login")"
check_eq "C4: owner unaffected from own network" "200" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'CF-Connecting-IP: 198.51.100.7' -d '{"password":"E2eTestPass123"}' "$BASE/api/admin/login")"

# --- bot lifecycle ---
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"name":"E2E Bot"}' "$BASE/api/admin/bots" > "$OUT/bot.json"
BOT_ID=$(jget "$OUT/bot.json" "j['bot']['id']")
if [ -n "$BOT_ID" ] && [[ "$BOT_ID" != JSONERR* ]] && [ "$BOT_ID" != "None" ]; then pass "bot created ($BOT_ID)"; else fail "bot created — got: $(cat "$OUT/bot.json")"; fi

# --- knowledge ingest ---
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"sourceType":"text","name":"Bakery FAQ","text":"Our bakery opens at 8 AM every day and closes at 6 PM. We sell sourdough bread for 5 dollars and rye bread for 4 dollars. Free delivery on orders above 20 dollars inside the city."}' \
  "$BASE/api/admin/bots/$BOT_ID/ingest" > "$OUT/ingest.json"
contains "ingest ok" '"ok":true' "$OUT/ingest.json"
CHUNKS=$(jget "$OUT/ingest.json" "j['chunks']")
[ "${CHUNKS:-0}" -ge 1 ] 2>/dev/null && pass "ingest produced chunks ($CHUNKS, backend $(jget "$OUT/ingest.json" "j['backend']"))" || fail "ingest chunks"

# --- storm (manual Q&A) ---
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"question":"What time do you open?","answer":"We open at 8 AM every day."}' \
  "$BASE/api/admin/bots/$BOT_ID/storm" > "$OUT/storm.json"
contains "storm entry added" '"ok":true' "$OUT/storm.json"

# --- F13: oversized documents flag truncation instead of storing a note chunk ---
python3 -c "
import json
sent = 'Our neighborhood bakery bakes fresh sourdough, rye and wholegrain loaves every single morning before sunrise while the ovens are cleaned and prepared nightly. '
paras = [f'Paragraph {i}: ' + sent * 3 for i in range(500)]
open('$OUT/bigdoc.json','w').write(json.dumps({'sourceType':'text','name':'Big Doc','text':'\n\n'.join(paras)}))
"
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d @"$OUT/bigdoc.json" \
  "$BASE/api/admin/bots/$BOT_ID/ingest" > "$OUT/biging.json"
contains "F13: truncation flagged in response" '"truncated":true' "$OUT/biging.json"

# --- public chat: L1 instant FAQ hit ---
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT_ID\",\"sessionId\":\"e2e-session-1\",\"message\":\"what time do you open?\"}" \
  "$BASE/api/public/chat" > "$OUT/chat1.sse"
contains "L1 storm answer fired" '"layer":"L1"' "$OUT/chat1.sse"
contains "L1 answer contains 8 AM" '8 AM' "$OUT/chat1.sse"

# --- public chat: L2 retrieval hit ---
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT_ID\",\"sessionId\":\"e2e-session-1\",\"message\":\"do you sell sourdough bread or rye bread?\"}" \
  "$BASE/api/public/chat" > "$OUT/chat2.sse"
if grep -q '"layer":"L1"' "$OUT/chat2.sse"; then
  pass "bread question answered via L1 (bonus)"
else
  contains "bread question answered via L2" '"layer":"L2"' "$OUT/chat2.sse"
fi
contains "bread answer mentions sourdough" 'sourdough' "$OUT/chat2.sse"

# --- public chat: unknown → L4 handoff + lead offer ---
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT_ID\",\"sessionId\":\"e2e-session-1\",\"message\":\"who is the president of mars?\"}" \
  "$BASE/api/public/chat" > "$OUT/chat3.sse"
contains "unknown question → handoff layer" '"layer":"L4"' "$OUT/chat3.sse"
contains "lead offer sent" '"leadOffer":true' "$OUT/chat3.sse"

# --- lead capture ---
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT_ID\",\"sessionId\":\"e2e-session-1\",\"name\":\"Visitor One\",\"email\":\"v1@example.com\"}" \
  "$BASE/api/public/lead" > "$OUT/lead.json"
contains "lead saved" '"ok":true' "$OUT/lead.json"

# --- live data connector (self-referential REST — no external network needed) ---
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' \
  -d "{\"type\":\"rest\",\"label\":\"E2E record\",\"config\":{\"url\":\"$BASE/api/public/bots/$BOT_ID\",\"method\":\"GET\",\"keyPath\":\"bot.name\",\"valuePath\":\"bot.greeting\"}}" \
  "$BASE/api/admin/bots/$BOT_ID/connectors" > "$OUT/conn.json"
CONN_ID=$(jget "$OUT/conn.json" "j['connector']['id']")
if [ -n "$CONN_ID" ] && [ "$CONN_ID" != "None" ] && [[ "$CONN_ID" != JSONERR* ]]; then pass "connector created"; else fail "connector created — got: $(cat "$OUT/conn.json")"; fi

curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{}' \
  "$BASE/api/admin/connectors/$CONN_ID/test" > "$OUT/contest.json"
contains "connector test OK" '"ok":true' "$OUT/contest.json"

# --- live intent wiring + live answer ---
curl -s -b "$OUT/cookies.txt" -X PATCH -H 'Content-Type: application/json' \
  -d "{\"live_intents\":[{\"keywords\":[\"record\"],\"connector_id\":\"$CONN_ID\",\"template\":\"Record: {key} — {value}\"}]}" \
  "$BASE/api/admin/bots/$BOT_ID" > "$OUT/patch.json"
contains "live intents saved" '"ok":true' "$OUT/patch.json"

curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT_ID\",\"sessionId\":\"e2e-session-2\",\"message\":\"tell me about the record\"}" \
  "$BASE/api/public/chat" > "$OUT/chat4.sse"
contains "live-data layer fired" '"layer":"live"' "$OUT/chat4.sse"
contains "live answer contains bot name" 'E2E Bot' "$OUT/chat4.sse"

# --- B3: live-data matching uses stripped search terms, not the whole question ---
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"name":"Sourdough Bread"}' \
  "$BASE/api/admin/bots" > "$OUT/bot2.json"
BOT2_ID=$(jget "$OUT/bot2.json" "j['bot']['id']")
if [ -n "$BOT2_ID" ] && [ "$BOT2_ID" != "None" ] && [[ "$BOT2_ID" != JSONERR* ]]; then pass "B3: product bot created"; else fail "B3: product bot created — got: $(cat "$OUT/bot2.json")"; fi
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' \
  -d "{\"type\":\"rest\",\"label\":\"Price list\",\"config\":{\"url\":\"$BASE/api/public/bots/$BOT2_ID\",\"method\":\"GET\",\"keyPath\":\"bot.name\",\"valuePath\":\"bot.greeting\"}}" \
  "$BASE/api/admin/bots/$BOT2_ID/connectors" > "$OUT/conn2.json"
CONN2_ID=$(jget "$OUT/conn2.json" "j['connector']['id']")
curl -s -b "$OUT/cookies.txt" -X PATCH -H 'Content-Type: application/json' \
  -d "{\"live_intents\":[{\"keywords\":[\"price\"],\"connector_id\":\"$CONN2_ID\",\"template\":\"{key}: {value}\"}]}" \
  "$BASE/api/admin/bots/$BOT2_ID" > /dev/null
# Old behavior: the full question was passed as the search term → no match.
# New behavior: terms = ["sourdough","bread"] → matches "Sourdough Bread".
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT2_ID\",\"sessionId\":\"e2e-session-3\",\"message\":\"how much is the price of sourdough bread?\"}" \
  "$BASE/api/public/chat" > "$OUT/chat5.sse"
contains "B3: live layer fired on natural question" '"layer":"live"' "$OUT/chat5.sse"
contains "B3: matched the product name, not the question" 'Sourdough Bread: ' "$OUT/chat5.sse"

# --- keyword that IS a product name: stripped search misses → unstripped retry ---
# "croissant" is stripped from "croissants", leaving filler token [stock]; the
# strict connectors would find zero rows, so connectorQuery retries with the
# unstripped tokens [croissants, stock] and matches "Butter Croissants".
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"name":"Butter Croissants"}' \
  "$BASE/api/admin/bots" > "$OUT/bot3.json"
BOT3_ID=$(jget "$OUT/bot3.json" "j['bot']['id']")
if [ -n "$BOT3_ID" ] && [ "$BOT3_ID" != "None" ] && [[ "$BOT3_ID" != JSONERR* ]]; then pass "retry: croissant bot created"; else fail "retry: croissant bot created — got: $(cat "$OUT/bot3.json")"; fi
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' \
  -d "{\"type\":\"rest\",\"label\":\"Croissant price\",\"config\":{\"url\":\"$BASE/api/public/bots/$BOT3_ID\",\"method\":\"GET\",\"keyPath\":\"bot.name\",\"valuePath\":\"bot.greeting\"}}" \
  "$BASE/api/admin/bots/$BOT3_ID/connectors" > "$OUT/conn3.json"
CONN3_ID=$(jget "$OUT/conn3.json" "j['connector']['id']")
curl -s -b "$OUT/cookies.txt" -X PATCH -H 'Content-Type: application/json' \
  -d "{\"live_intents\":[{\"keywords\":[\"croissant\"],\"connector_id\":\"$CONN3_ID\",\"template\":\"{key}: {value}\"}]}" \
  "$BASE/api/admin/bots/$BOT3_ID" > /dev/null
curl -s -H 'Content-Type: application/json' -d "{\"botId\":\"$BOT3_ID\",\"sessionId\":\"e2e-session-4\",\"message\":\"do you have croissants in stock?\"}" \
  "$BASE/api/public/chat" > "$OUT/chat6.sse"
contains "retry: live layer fired on croissant question" '"layer":"live"' "$OUT/chat6.sse"
contains "retry: matched the croissant product" 'Butter Croissants: ' "$OUT/chat6.sse"

# --- learning loop: unknown questions queue + CSV export ---
curl -s -b "$OUT/cookies.txt" "$BASE/api/admin/unknown" > "$OUT/unknown.json"
contains "unknown questions captured" 'president of mars' "$OUT/unknown.json"

# --- C6: storm drafts come from the LLM + knowledge, never the handoff text ---
MSG_ID=$(jget "$OUT/unknown.json" "j['unknown'][0]['last_id']")
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d "{\"messageId\":$MSG_ID}" \
  "$BASE/api/admin/storm/draft" > "$OUT/draft.json"
contains "C6: draft without LLM is empty" '"answer":""' "$OUT/draft.json"
contains "C6: draft explains why" 'write the answer yourself' "$OUT/draft.json"
if grep -q "connect you with the team" "$OUT/draft.json"; then
  fail "C6: handoff text leaked into the draft"
else
  pass "C6: no handoff text in the draft"
fi

# --- D7: WhatsApp webhook is inactive without the app secret; signed only after ---
check_eq "D7: unsigned POST, nothing configured -> 401" "401" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"entry":[{"changes":[]}]}' "$BASE/api/whatsapp")"
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' \
  -d '{"numberId":"111111111111111","verifyToken":"e2e-verify","token":"e2e-token","appSecret":"e2e-app-secret"}' \
  "$BASE/api/admin/whatsapp" > "$OUT/waset.json"
contains "D7: whatsapp config saved" '"ok":true' "$OUT/waset.json"
check_eq "D7: unsigned POST with app secret set -> 401" "401" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"entry":[{"changes":[]}]}' "$BASE/api/whatsapp")"
WA_BODY='{"entry":[{"changes":[{"value":{"messages":[{"from":"255","type":"text","text":{"body":"hi"}}]}}]}]}'
WA_SIG=$(python3 -c "import hmac,hashlib;print('sha256='+hmac.new(b'e2e-app-secret',b'''$WA_BODY''',hashlib.sha256).hexdigest())")
check_eq "D7: correctly signed POST accepted" "200" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H "X-Hub-Signature-256: $WA_SIG" -d "$WA_BODY" "$BASE/api/whatsapp")"
check_eq "D7: GET webhook handshake still uses verify token" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/whatsapp?hub.mode=subscribe&hub.verify_token=e2e-verify&hub.challenge=CHAL")"

# --- E9: message retention setting + immediate housekeeping ---
curl -s -b "$OUT/cookies.txt" "$BASE/api/admin/settings" > "$OUT/settings.json"
check_eq "E9: default retention 180" "180" "$(jget "$OUT/settings.json" "j['retention_days']")"
curl -s -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"retention_days":180}' "$BASE/api/admin/settings" > "$OUT/setret.json"
contains "E9: retention saved" '"ok":true' "$OUT/setret.json"
check_eq "E9: retention below minimum rejected" "400" "$(curl -s -o /dev/null -w '%{http_code}' -b "$OUT/cookies.txt" -H 'Content-Type: application/json' -d '{"retention_days":1}' "$BASE/api/admin/settings")"
curl -s -b "$OUT/cookies.txt" -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/api/admin/maintenance" > "$OUT/maint.json"
contains "E9: maintenance purge ran" '"purged"' "$OUT/maint.json"

check_eq "leads CSV export" "200" "$(curl -s -b "$OUT/cookies.txt" -o "$OUT/leads.csv" -w '%{http_code}' "$BASE/api/admin/leads/export")"
contains "leads CSV has header" 'created_at' "$OUT/leads.csv"

# --- health check ---
curl -s -b "$OUT/cookies.txt" "$BASE/api/admin/health" > "$OUT/health.json"
contains "health: d1 checked" '"key":"d1"' "$OUT/health.json"
HEALTH_OK=$(jget "$OUT/health.json" "j['ok']")
check_eq "health: all required green" "True" "$HEALTH_OK"

# --- data export ---
check_eq "bot export" "200" "$(curl -s -b "$OUT/cookies.txt" -o "$OUT/export.json" -w '%{http_code}' "$BASE/api/admin/bots/$BOT_ID/export")"
contains "export has chunks" '"chunks"' "$OUT/export.json"
if grep -q "document truncated at the per-document" "$OUT/export.json"; then
  fail "F13: truncation note was stored as a chunk"
else
  pass "F13: no truncation note stored as a chunk"
fi

# --- bot info endpoint ---
curl -s -D "$OUT/pubbot_headers.txt" -o "$OUT/pubbot.json" "$BASE/api/public/bots/$BOT_ID"
contains "public bot info" '"name":"E2E Bot"' "$OUT/pubbot.json"
contains "F12: Cache-Control on bot info" 'max-age=300' "$OUT/pubbot_headers.txt"

say ""
say "=============================="
say "E2E RESULT: $PASS passed, $FAIL failed"
say "=============================="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
