#!/usr/bin/env bash
# Smoke test of a running Sentinel stack (Requirements 12.2, 8.6, 8.10).
#
#   scripts/smoke_test.sh [BASE_URL]
#
# BASE_URL defaults to $SENTINEL_URL, then http://127.0.0.1:8080 (the dashboard, run on the
# server) or the public https URL printed by `instabox-port publish`.
# SENTINEL_TOKEN (optional): a Clerk session JWT of an allowed operator. Without it the checks
# that need a token are skipped, not failed: /api/health answers 401 unless PUBLIC_READ_ONLY=true,
# and the fault cycle needs an Operator.
#
# Environment
#   SENTINEL_URL            base URL (same as the argument)
#   SENTINEL_TOKEN          Clerk session token, sent as `Authorization: Bearer`; never printed
#   SMOKE_SERVICES_WAIT     seconds to wait for every service to report health (default 180)
#   SMOKE_RECOVER_TIMEOUT   seconds to wait for the incident to resolve (default 240)
#   SMOKE_FAULT             scenario for the fault-and-recover cycle (default crash)
#
# Exit code 0 when no check failed (skips are allowed), 1 otherwise.
set -u

BASE="${1:-${SENTINEL_URL:-http://127.0.0.1:8080}}"
BASE="${BASE%/}"
TOKEN="${SENTINEL_TOKEN:-}"
SERVICES_WAIT="${SMOKE_SERVICES_WAIT:-180}"
RECOVER_TIMEOUT="${SMOKE_RECOVER_TIMEOUT:-240}"
FAULT="${SMOKE_FAULT:-crash}"

PY=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys" >/dev/null 2>&1; then PY="$cand"; break; fi
done
if [ -z "$PY" ] || ! command -v curl >/dev/null 2>&1; then
  echo "smoke_test.sh needs curl and python3 (or python) on PATH" >&2
  exit 2
fi

FAILED=0
pass() { echo "PASS  $*"; }
skip() { echo "SKIP  $*"; }
fail() { echo "FAIL  $*"; FAILED=1; }

# http CODE_VAR BODY_FILE METHOD PATH [JSON_BODY] -> sets the HTTP status in $HTTP_CODE, body in $BODY_FILE
BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT
HTTP_CODE=0
http() {
  local method="$1" path="$2" data="${3:-}"
  local args=(-sS -o "$BODY_FILE" -w '%{http_code}' --max-time 30 -X "$method")
  # The token goes through a curl config on stdin so it never appears in the process list.
  local cfg=""
  if [ -n "$TOKEN" ]; then cfg="header = \"Authorization: Bearer $TOKEN\""; fi
  if [ -n "$data" ]; then args+=(-H 'Content-Type: application/json' --data "$data"); fi
  HTTP_CODE="$(printf '%s\n' "$cfg" | curl "${args[@]}" -K - "$BASE$path" 2>/dev/null)" || HTTP_CODE=0
}

# jget EXPR : evaluate a Python expression over the parsed body file as `d`
jget() {
  "$PY" - "$BODY_FILE" "$1" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        d = json.load(f)
    print(eval(sys.argv[2], {"d": d}))
except Exception:
    print("")
PYEOF
}

echo "Sentinel smoke test against $BASE"
[ -n "$TOKEN" ] && echo "(operator token supplied)" || echo "(no SENTINEL_TOKEN: token-only checks are skipped)"

# 1. Dashboard reachable (HTTP 200, serves the SPA).
http GET /
if [ "$HTTP_CODE" = "200" ]; then pass "dashboard answers HTTP 200 on /"; else fail "dashboard / returned HTTP $HTTP_CODE"; fi

# 2. API reachable through the dashboard proxy (same origin) and backend health.
http GET /api/health
case "$HTTP_CODE" in
  200)
    db="$(jget "d['database']['status']")"
    docker_state="$(jget "d['docker']['status']")"
    llm_mode="$(jget "d['llm']['mode']")"
    if [ "$db" = "ok" ]; then pass "backend health: database ok (docker: ${docker_state:-?}, llm mode: ${llm_mode:-?})"
    else fail "backend health: database status '${db:-?}'"; fi
    if [ "$docker_state" = "error" ]; then fail "backend cannot reach the Docker API (check DOCKER_GID and the socket mount)"; fi
    ;;
  401|403)
    if [ -n "$TOKEN" ]; then fail "/api/health rejected the supplied token (HTTP $HTTP_CODE)"
    else pass "/api/health reachable through the proxy, auth enforced (HTTP $HTTP_CODE); database check skipped without a token"; fi
    ;;
  *) fail "/api/health returned HTTP $HTTP_CODE" ;;
esac

# 3. Every managed service reports a health result.
if [ "$HTTP_CODE" = "200" ] || [ -n "$TOKEN" ]; then
  deadline=$(( $(date +%s) + SERVICES_WAIT ))
  unknown="?"
  while :; do
    http GET /api/services
    if [ "$HTTP_CODE" = "200" ]; then
      unknown="$(jget "','.join(s['name'] for s in d if s.get('status') in (None, '', 'unknown'))")"
      total="$(jget "len(d)")"
      [ -z "$unknown" ] && [ "${total:-0}" -gt 0 ] && break
    fi
    [ "$(date +%s)" -ge "$deadline" ] && break
    sleep 5
  done
  if [ "$HTTP_CODE" = "200" ] && [ -z "$unknown" ] && [ "${total:-0}" -gt 0 ]; then
    pass "all $total managed services report a health result"
  else
    fail "services without a health result after ${SERVICES_WAIT}s: ${unknown:-n/a} (last HTTP $HTTP_CODE)"
  fi
else
  skip "service health (needs PUBLIC_READ_ONLY=true or SENTINEL_TOKEN)"
fi

# 4. One fault-and-recover cycle through the API.
if [ -z "$TOKEN" ]; then
  skip "fault-and-recover cycle (set SENTINEL_TOKEN to a Clerk session token of an allowed operator)"
else
  http GET "/api/incidents?limit=1"
  baseline="$(jget "max([i['id'] for i in d] or [0])")"
  baseline="${baseline:-0}"
  http POST /api/faults "{\"scenario\":\"$FAULT\"}"
  if [ "$HTTP_CODE" != "200" ]; then
    fail "fault injection '$FAULT' returned HTTP $HTTP_CODE"
  else
    echo "      injected '$FAULT'; waiting up to ${RECOVER_TIMEOUT}s for an incident to resolve"
    deadline=$(( $(date +%s) + RECOVER_TIMEOUT ))
    outcome=""
    while [ "$(date +%s)" -lt "$deadline" ]; do
      http GET "/api/incidents?limit=20"
      if [ "$HTTP_CODE" = "200" ]; then
        outcome="$(jget "next((str(i['id'])+':'+i['state'] for i in d if i['id']>$baseline and i['state'] in ('resolved','escalated')), '')")"
        [ -n "$outcome" ] && break
      fi
      sleep 5
    done
    case "$outcome" in
      *:resolved)  pass "fault '$FAULT' recovered: incident ${outcome%%:*} resolved" ;;
      *:escalated) fail "incident ${outcome%%:*} escalated instead of resolving" ;;
      *)           fail "no incident reached resolved within ${RECOVER_TIMEOUT}s (it may be awaiting approval)" ;;
    esac
    # Always return the demo environment to baseline.
    http POST /api/faults/reset
    if [ "$HTTP_CODE" = "200" ]; then pass "demo environment reset to baseline"; else fail "fault reset returned HTTP $HTTP_CODE"; fi
  fi
fi

echo
if [ "$FAILED" -eq 0 ]; then echo "Smoke test passed."; else echo "Smoke test FAILED."; fi
exit "$FAILED"
