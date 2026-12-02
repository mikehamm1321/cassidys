#!/usr/bin/env bash
# End-to-end check of the real HTTP API on a temp DB. No real POS and no phone.
#   With HUB_BASE_URL and HUB_API_KEY of a DEVELOPMENT Cassidy's POS hub: plays a simulated carryout call
#   (never created on the hub unless HUB_TEST_ORDERS=true), then staff mark it handled.
#   Without them: checks that the service starts and refuses calls (hub_not_configured).
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8765}"
TMP="$(mktemp -d)"
# Values from the shell win over .env; empty means "no hub" even when .env names one.
export HUB_BASE_URL="${HUB_BASE_URL:-}" HUB_API_KEY="${HUB_API_KEY:-}" HUB_TEST_ORDERS="${HUB_TEST_ORDERS:-false}"
export ENVIRONMENT=development DATABASE_URL="sqlite:///$TMP/smoke.db" AI_MODE=test_only
export AGENT_API_TOKENS="voice:smoke-agent-token-000000" STAFF_API_TOKENS="maria:smoke-staff-token-000000"
export ADMIN_API_TOKENS="owner:smoke-admin-token-000000"
A="Authorization: Bearer smoke-agent-token-000000"; S="Authorization: Bearer smoke-staff-token-000000"
B="http://127.0.0.1:$PORT"

.venv/bin/uvicorn --factory app.api.main:app_factory --port "$PORT" --log-level warning >"$TMP/server.log" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; rm -rf "$TMP"' EXIT
for _ in $(seq 1 50); do curl -sf "$B/api/health" >/dev/null && break; sleep 0.2; done

j() { .venv/bin/python -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
post() { local body="${3:-}"; curl -sf -X POST "$B$1" -H "$2" -H 'Content-Type: application/json' -d "${body:-"{}"}"; }

if [ -z "$HUB_BASE_URL" ] || [ -z "$HUB_API_KEY" ]; then
  curl -sf "$B/api/health" | j '"1. no hub configured: health ok=" + str(d["ok"])'
  post /api/sessions "$A" '{"channel":"simulator"}' | j '"2. new call -> " + d["action"] + " (" + d["reason"] + ")"'
  post /api/staff/kill-switch "$S" | j '"3. kill switch -> ai_mode=" + d["ai_mode"]'
  post /api/sessions "$A" '{"channel":"phone"}' | j '"4. new call while off -> " + d["action"] + " (" + d["reason"] + ")"'
  echo "SMOKE TEST PASSED (no hub; set HUB_BASE_URL and HUB_API_KEY of a development hub for a full call)"
  exit 0
fi

SID=$(post /api/sessions "$A" '{"channel":"simulator","caller_number":"8315550142"}' | j 'd["session_id"]')
echo "1. call started (session ${SID:0:8})"
post "/api/sessions/$SID/tools/add_item" "$A" '{"item_id":"pizza_cheese","size_id":"large","quantity":2,"options":[{"option_id":"pepperoni"}]}' | j '"2. added: " + d["items"][0]["description"]'
post "/api/sessions/$SID/tools/set_fulfillment" "$A" '{"order_type":"DELIVERY"}' | j '"3. delivery refused: " + d["error"]'
post "/api/sessions/$SID/tools/set_customer" "$A" '{"first_name":"Test","confirm_phone":"8315550142"}' >/dev/null
post "/api/sessions/$SID/tools/set_fulfillment" "$A" '{"order_type":"PICKUP","tender":"PAY_AT_PICKUP"}' >/dev/null
V=$(post "/api/sessions/$SID/tools/validate_order" "$A")
TOKEN=$(echo "$V" | j 'd["replay_token"]')
echo "$V" | j '"4. replay: " + d["replay_text"]'
post "/api/sessions/$SID/tools/submit_for_review" "$A" "{\"replay_token\":\"$TOKEN\",\"consent_utterance\":\"yes\"}" | j '"5. agent says: " + d["say"]'
post "/api/sessions/$SID/end" "$A" >/dev/null

ORDER=$(curl -sf "$B/api/staff/orders?status=pending_review" -H "$S")
OID=$(echo "$ORDER" | j 'd[0]["id"]'); VER=$(echo "$ORDER" | j 'd[0]["version"]')
echo "$ORDER" | j '"6. staff queue: hub status " + d[0]["hub"]["status"] + ", total " + str(d[0]["quote"]["total"])'
post "/api/staff/orders/$OID/action" "$S" "{\"action\":\"entered_in_pos\",\"version\":$VER,\"note\":\"smoke test\"}" | j '"7. final status: " + d["status"]'
post "/api/staff/kill-switch" "$S" | j '"8. kill switch -> ai_mode=" + d["ai_mode"]'
post /api/sessions "$A" '{"channel":"phone"}' | j '"9. new call while off -> " + d["action"] + " (" + d["reason"] + ")"'
echo "SMOKE TEST PASSED"
