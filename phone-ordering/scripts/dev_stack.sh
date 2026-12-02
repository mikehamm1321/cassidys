#!/usr/bin/env bash
# Dev stack: Postgres + Cassidy's POS hub (clock held at 18:00, port 4010) + ordering service (relay, port 4100).
# Usage: POS_DIR=<cassidys-pos checkout> scripts/dev_stack.sh up|down|status|soldout <toppingId> on|off|soldout-size <size> on|off
# For building and testing only, never against the shop: a throwaway hub and relay on this machine, so
# scripted calls (scenarios/hub) and the relay path can run without a phone call. Needs root (Postgres
# runs as the postgres user), PostgreSQL 16 binaries, and Node 26 + pnpm 10 under $DEVSTACK_DIR/node.
# The POS checkout must hold the relay (POS task M7-T13; branch integration/2026-11 or later).
# Keys are created into $DEVSTACK_DIR with mode 600 and never printed; source env.hub or env.relay.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
D=${DEVSTACK_DIR:-$HERE/../.devstack}
POS=${POS_DIR:?set POS_DIR to a cassidys-pos checkout that has the relay}
CLOCK=$HERE/dev_stack_clock.mjs  # holds a process's clock at an open hour (DEV_CLOCK_AT / DEV_CLOCK_OFFSET_MS)
LOGS=$D/logs; PIDS=$D/pids
PGBIN=/usr/lib/postgresql/16/bin
# Postgres refuses root and the scratchpad is root-only (0700), so the real cluster lives here
# and $D/pg is a symlink to it.
PGREAL=/var/lib/cassidys-devpg
PGPORT=55432
HUB_PORT=4010
RELAY_PORT=4100
HUB_URL=http://127.0.0.1:$HUB_PORT
RELAY_URL=http://127.0.0.1:$RELAY_PORT
HUB_DB=cassidys_dev
RELAY_DB=cassidys_ordering
HUB_DB_URL=postgres://cassidys:cassidys@127.0.0.1:$PGPORT/$HUB_DB
RELAY_DB_URL=postgres://cassidys:cassidys@127.0.0.1:$PGPORT/$RELAY_DB
export PATH=$D/node/bin:$PATH
umask 077
mkdir -p "$LOGS" "$PIDS"

say() { printf '%s\n' "$*"; }
alive() { [ -s "$PIDS/$1.pid" ] && kill -0 "$(cat "$PIDS/$1.pid")" 2>/dev/null; }
psql_su() { runuser -u postgres -- "$PGBIN/psql" -h 127.0.0.1 -p $PGPORT -d postgres -v ON_ERROR_STOP=1 -qtA "$@"; }

wait_http() { # url tries
  local i; for i in $(seq 1 "${2:-60}"); do curl -fsS -m 2 -o /dev/null "$1" 2>/dev/null && return 0; sleep 1; done; return 1; }

pg_up() {
  if [ ! -d "$PGREAL/base" ]; then
    mkdir -p "$PGREAL"; chown postgres:postgres "$PGREAL"; chmod 700 "$PGREAL"
    runuser -u postgres -- "$PGBIN/initdb" -D "$PGREAL" -U postgres --auth=trust -E UTF8 >"$LOGS/initdb.log" 2>&1 || { say "initdb failed (see $LOGS/initdb.log)"; return 1; }
  fi
  [ -e "$D/pg" ] || ln -s "$PGREAL" "$D/pg"
  [ -e "$LOGS/postgres.log" ] || ln -s "$PGREAL/server.log" "$LOGS/postgres.log"
  if ! runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGREAL" status >/dev/null 2>&1; then
    runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGREAL" -l "$PGREAL/server.log" -w \
      -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$PGREAL -c fsync=off" start >/dev/null || { say "postgres failed to start"; return 1; }
  fi
  psql_su -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cassidys') THEN CREATE ROLE cassidys LOGIN SUPERUSER PASSWORD 'cassidys'; END IF; END \$\$;"
  for db in $HUB_DB $RELAY_DB; do
    [ "$(psql_su -c "SELECT 1 FROM pg_database WHERE datname='$db'")" = 1 ] || psql_su -c "CREATE DATABASE $db OWNER cassidys"
  done
}

secret_file() { # name: create a random 64-hex secret file if missing
  [ -s "$D/$1" ] || { openssl rand -hex 32 >"$D/$1"; chmod 600 "$D/$1"; }
}

write_envs() {
  cat >"$D/env.hub" <<EOT
# source me: talk to the hub directly (ai-orders key)
export HUB_BASE_URL=$HUB_URL
HUB_API_KEY="\$(cat $D/hub_key)"; export HUB_API_KEY
EOT
  cat >"$D/env.relay" <<EOT
# source me: talk to the hub through the relay (agent key)
export HUB_BASE_URL=$RELAY_URL
HUB_API_KEY="\$(cat $D/relay_agent_key)"; export HUB_API_KEY
EOT
  chmod 600 "$D/env.hub" "$D/env.relay"
}

start_proc() { # name cwd logfile -- env... cmd...
  local name=$1 cwd=$2; shift 2
  alive "$name" && return 0
  ( cd "$cwd" && exec setsid env "$@" ) >>"$LOGS/$name.log" 2>&1 </dev/null &
  echo $! >"$PIDS/$name.pid"
}

cmd_up() {
  [ -x "$D/node/bin/node" ] || { say "Node 26 missing at $D/node"; return 1; }
  [ -d "$POS/node_modules" ] || (cd "$POS" && pnpm install --frozen-lockfile >"$LOGS/install.log" 2>&1) || { say "pnpm install failed"; return 1; }
  pg_up || return 1
  say "postgres up on 127.0.0.1:$PGPORT"
  secret_file ordering_hub_key; secret_file relay_agent_key
  write_envs
  # migrate + seed (idempotent): hub DB only; the ordering service migrates its own DB at start
  (cd "$POS" && DATABASE_URL=$HUB_DB_URL pnpm db:migrate >"$LOGS/migrate.log" 2>&1 && DATABASE_URL=$HUB_DB_URL pnpm db:seed >"$LOGS/seed.log" 2>&1) || { say "migrate/seed failed (see $LOGS/migrate.log, seed.log)"; return 1; }
  # relay (ordering service) first, so the hub's first heartbeat lands
  start_proc relay "$POS/apps/cloud-api" \
    NODE_ENV=development HOST=127.0.0.1 PORT=$RELAY_PORT \
    ORDERING_HUB_KEY="$(cat "$D/ordering_hub_key")" ORDERING_AGENT_KEY="$(cat "$D/relay_agent_key")" \
    ORDERING_DATABASE_URL=$RELAY_DB_URL LOG_LEVEL=info \
    DEV_CLOCK_AT=18:00 NODE_OPTIONS="--import=$CLOCK" \
    "$POS/apps/cloud-api/node_modules/.bin/tsx" src/main.ts
  wait_http "$RELAY_URL/healthz" 5 || true
  # hub with its clock at 18:00
  start_proc hub "$POS/apps/api" \
    NODE_ENV=development HOST=127.0.0.1 LOCATION_ID=loc_main DATABASE_URL=$HUB_DB_URL LOG_LEVEL=info \
    INTERNET_CHECK_URL=off \
    ONLINE_ORDERING_URL=$RELAY_URL ONLINE_ORDERING_KEY="$(cat "$D/ordering_hub_key")" ONLINE_ORDERING=on \
    AI_ORDERS_VIA_ORDERING_SERVICE=on ONLINE_ORDERING_POLL_MS=2000 \
    "$POS/apps/api/node_modules/.bin/tsx" scripts/dev-hub-at.ts 18:00 $HUB_PORT
  wait_http "$HUB_URL/v1/health" 90 || { say "hub did not become healthy (see $LOGS/hub.log)"; return 1; }
  say "hub up on $HUB_URL (clock held at 18:00), relay on $RELAY_URL"
  if [ ! -s "$D/hub_key" ]; then
    (cd "$POS" && DATABASE_URL=$HUB_DB_URL pnpm --silent hub:key create ai-orders "devstack ai agent" 2>>"$LOGS/hubkey.err" | tail -n1 >"$D/hub_key.tmp")
    if [ "$(wc -c <"$D/hub_key.tmp")" -gt 20 ]; then mv "$D/hub_key.tmp" "$D/hub_key"; chmod 600 "$D/hub_key"; else rm -f "$D/hub_key.tmp"; say "hub key creation failed (see $LOGS/hubkey.err)"; return 1; fi
    say "created hub key ($(cut -c1-6 "$D/hub_key")…) -> $D/hub_key"
  fi
  say "files: $D/env.hub  $D/env.relay (source one of them)"
}

stop_proc() {
  local n=$1 p
  alive "$n" || { rm -f "$PIDS/$n.pid"; return 0; }
  p=$(cat "$PIDS/$n.pid"); kill -- "-$p" 2>/dev/null || kill "$p" 2>/dev/null
  for _ in $(seq 1 20); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null
  rm -f "$PIDS/$n.pid"; say "stopped $n"
}

cmd_down() {
  stop_proc hub; stop_proc relay
  if runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGREAL" status >/dev/null 2>&1; then
    runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGREAL" -m fast -w stop >/dev/null && say "stopped postgres"
  fi
}

chk() { # label cmd...
  local l=$1; shift; if "$@" >/dev/null 2>&1; then say "PASS $l"; else say "FAIL $l"; fi; }
J() { python3 -c "import sys,json;d=json.load(sys.stdin);$1"; }
get() { curl -fsS -m 10 -H "X-Api-Key: $(cat "$2")" "$1"; }

cmd_status() {
  local pgpid=""; [ -f "$PGREAL/postmaster.pid" ] && pgpid=$(head -1 "$PGREAL/postmaster.pid")
  say "postgres  port $PGPORT  pid ${pgpid:--}"
  say "hub       port $HUB_PORT  pid $(cat "$PIDS/hub.pid" 2>/dev/null || echo -)  (clock held at 18:00 from its start)"
  say "relay     port $RELAY_PORT  pid $(cat "$PIDS/relay.pid" 2>/dev/null || echo -)"
  chk "hub GET /v1/health ok" bash -c "curl -fsS -m 5 $HUB_URL/v1/health | python3 -c 'import sys,json;assert json.load(sys.stdin)[\"status\"]==\"ok\"'"
  [ -s "$D/hub_key" ] || { say "FAIL hub key missing"; return 1; }
  chk "hub whoami scope ai-orders" bash -c "curl -fsS -m 5 -H \"X-Api-Key: \$(cat $D/hub_key)\" $HUB_URL/v1/integrations/whoami | python3 -c 'import sys,json;assert json.load(sys.stdin)[\"scope\"]==\"ai-orders\"'"
  local m; m=$(get $HUB_URL/v1/integrations/ai/menu-schema "$D/hub_key" 2>/dev/null | J "print(len(d.get('items',[])), d.get('menuStatus'))" 2>/dev/null) && say "PASS hub menu-schema 200 (items, menuStatus: $m)" || say "FAIL hub menu-schema"
  local s; s=$(get $HUB_URL/v1/integrations/ai-orders/status "$D/hub_key" 2>/dev/null | J "print(d.get('status') or d.get('state'))" 2>/dev/null); [ "$s" = OPEN ] && say "PASS hub ai-orders status OPEN" || say "FAIL hub ai-orders status ($s)"
  if [ -s "$D/relay_agent_key" ]; then
    local wc; wc=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "X-Api-Key: $(cat "$D/relay_agent_key")" $RELAY_URL/v1/integrations/whoami)
    say "SKIP relay whoami (HTTP $wc: the relay has no whoami route, by design)"
    m=$(get $RELAY_URL/v1/integrations/ai/menu-schema "$D/relay_agent_key" 2>/dev/null | J "print(len(d.get('items',[])), d.get('menuStatus'))" 2>/dev/null) && say "PASS relay menu-schema 200 (items, menuStatus: $m)" || say "FAIL relay menu-schema"
    s=$(get $RELAY_URL/v1/integrations/ai-orders/status "$D/relay_agent_key" 2>/dev/null | J "print(d.get('status') or d.get('state'))" 2>/dev/null); [ "$s" = OPEN ] && say "PASS relay ai-orders status OPEN" || say "FAIL relay ai-orders status ($s)"
    local q; q=$(curl -fsS -m 15 -H "X-Api-Key: $(cat "$D/relay_agent_key")" -H 'content-type: application/json' -d "$(quote_body)" $RELAY_URL/v1/integrations/ai-orders/quote 2>/dev/null | J "print('ok=%s totalCents=%s'%(d.get('ok'),d.get('totalCents', (d.get('totals') or {}).get('totalCents'))))" 2>/dev/null) && say "PASS relay quote ($q)" || say "FAIL relay quote"
  fi
}

# (hub:pair runs under the shifted clock: the hub judges code expiry by its own held clock)
# ---- manager actions on the running hub (sold out / back) ----
hub_offset_ms() { # the running hub's clock minus the real clock, in ms (its status endpoint reports its own now)
  local n; n=$(curl -fsS -m 5 -H "X-Api-Key: $(cat "$D/hub_key")" $HUB_URL/v1/integrations/ai-orders/status | python3 -c 'import sys,json,datetime as d;t=d.datetime.fromisoformat(json.load(sys.stdin)["now"].replace("Z","+00:00"));print(int((t.timestamp()-d.datetime.now().timestamp())*1000))') || return 1
  echo "$n"
}
device_token() { # pair this dev machine once; token kept in $D/device_token
  if [ -s "$D/device_token" ]; then
    # still valid? (a reset database forgets the device)
    local c; c=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "x-device-token: $(cat "$D/device_token")" $HUB_URL/v1/auth/employees)
    [ "$c" = 200 ] && return 0
  fi
  local out code; off=$(hub_offset_ms) || return 1
  out=$(cd "$POS" && DEV_CLOCK_OFFSET_MS=$off NODE_OPTIONS="--import=$CLOCK" DATABASE_URL=$HUB_DB_URL pnpm --silent hub:pair 2>&1) || { say "hub:pair failed"; return 1; }
  code=$(printf '%s' "$out" | grep -o 'Pairing code [0-9]*' | grep -o '[0-9]*$')
  [ -n "$code" ] || { say "no pairing code parsed"; return 1; }
  curl -fsS -m 10 -H 'content-type: application/json' -d "{\"pairingCode\":\"$code\",\"name\":\"devstack manager script\"}" $HUB_URL/v1/devices/register \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["deviceToken"])' >"$D/device_token.tmp" || { rm -f "$D/device_token.tmp"; say "device register failed"; return 1; }
  mv "$D/device_token.tmp" "$D/device_token"; chmod 600 "$D/device_token"
}

cmd_avail() { # kind id on|off   (on = available, off = sold out)
  local kind=$1 id=$2 state=${3:-} avail path
  case "$state" in on) avail=true ;; off) avail=false ;; *) say "usage: $0 soldout|soldout-size <id> on|off  (on = sold out)"; return 64 ;; esac
  # CLI wording: "soldout X on" = mark sold out; "off" = back on
  if [ "$state" = on ]; then avail=false; else avail=true; fi
  [ "$kind" = modifier ] && path=modifiers || path=sizes
  curl -fsS -m 5 -o /dev/null $HUB_URL/v1/health || { say "hub not running"; return 1; }
  device_token || return 1
  local tok session
  session=$(curl -fsS -m 10 -H "x-device-token: $(cat "$D/device_token")" -H 'content-type: application/json' -d '{"pin":"3456"}' $HUB_URL/v1/auth/pin \
    | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get("token") or d.get("sessionToken"))') || { say "manager sign-in failed"; return 1; }
  local resp http
  resp=$(curl -sS -m 20 -w '\n%{http_code}' -H "authorization: Bearer $session" -H "x-device-token: $(cat "$D/device_token")" \
    -H "idempotency-key: devstack-$kind-$id-$avail-$(date +%s%N)" -H 'content-type: application/json' \
    -d "{\"available\":$avail}" "$HUB_URL/v1/menu/$path/$id/availability")
  http=$(printf '%s' "$resp" | tail -n1)
  if [ "$http" -ge 200 ] && [ "$http" -lt 300 ]; then say "OK $kind $id available=$avail ($(printf '%s' "$resp" | head -n1 | cut -c1-200))"; else say "FAILED HTTP $http: $(printf '%s' "$resp" | head -n1 | cut -c1-300)"; return 1; fi
}

quote_body() { echo '{"fulfillment":{"type":"PICKUP"},"cart":{"lines":[{"itemId":"pizza_cheese","variantId":"large","quantity":1}]}}'; }

case "${1:-}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  soldout) cmd_avail modifier "${2:-}" "${3:-}" ;;
  soldout-size) cmd_avail size "${2:-}" "${3:-}" ;;
  *) say "usage: $0 up|down|status|soldout <modifierId> on|off|soldout-size <sizeKey> on|off"; exit 64 ;;
esac
