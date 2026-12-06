#!/usr/bin/env bash
# Return the live Instabox stack to a quiet, healthy baseline (Step B1).
# Run from the repository root on your workstation (bash or WSL), server awake:
#
#   scripts/reset_live.sh [--wait SECONDS]
#
# It runs `python -m sentinel.live_reset` INSIDE the backend container (the same way
# `scripts/e2e_live.sh` runs the demo), so it uses the backend's own code with the shared database
# and Docker socket. Nothing is exposed on the public URL and no token is needed. In order:
#   1. pending approvals are cancelled (and their planned actions marked cancelled), audited;
#   2. FaultInjector.reset: faults cleared, orders-api back on the `latest` tag with FAULTY=0,
#      scale replicas removed, isolated containers reconnected to sentinel-app, stopped ones started;
#   3. the live pipeline gets --wait seconds (default 60) to finish incidents still in flight;
#   4. incidents still unfinished are closed (open, all alerts cleared) or escalated without running
#      their plan;
#   5. every escalated incident nobody acknowledged gets an `escalation_ack` audit entry from the
#      operator `live-reset` (the entry POST /api/incidents/{id}/ack writes).
# Audit data is never deleted. The JSON report ends with `"quiet": true` when no incident is open,
# no approval is pending and every managed container is at the demo baseline; exit code 0 only then.
#
# Afterwards check the public read-only API (PUBLIC_READ_ONLY=true allows GET without a token):
#   curl -s $URL/api/health; curl -s $URL/api/incidents; curl -s $URL/api/approvals
set -uo pipefail
cd "$(dirname "$0")/.."
bash scripts/remote.sh "docker compose exec -T backend python -m sentinel.live_reset $*"
