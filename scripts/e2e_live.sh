#!/usr/bin/env bash
# Real end-to-end self-healing on the Instabox server (task 16.2, step 5).
# Run from the repository root on your workstation (bash or WSL):
#
#   scripts/e2e_live.sh [scenario ...]      default: cpu_hog database_failure bad_deployment rule_based
#
# Each scenario runs INSIDE the backend container (`python -m sentinel.demo --in-process`): the
# DemoRunner injects the fault into the live demo stack through the container's Docker socket and
# follows the incident that the live backend detects, diagnoses, remediates and verifies. No token
# is needed and nothing is exposed on the public URL. bad_deployment is approved in-process
# (`--auto-approve`).
#
# rule_based: the LLM switch of the live backend cannot be reached from another process, so the
# backend is recreated with empty NEXUS_API_KEY / NEXUS_API_URL (a throw-away compose override in
# /tmp on the server), the scenario runs, and the backend is recreated again with the normal
# configuration. The server .env is never modified.
#
# Output: per-stage table, total time to recovery and the diagnosis source (llm | rule_based).
set -uo pipefail
cd "$(dirname "$0")/.."
SCEN=("$@"); [ "${#SCEN[@]}" -gt 0 ] || SCEN=(cpu_hog database_failure bad_deployment rule_based)
remote() { bash scripts/remote.sh "$1"; }
wait_healthy() {
  remote 'for i in $(seq 1 60); do s=$(docker inspect -f "{{.State.Health.Status}}" sentinel-backend 2>/dev/null); [ "$s" = healthy ] && { echo "backend healthy"; exit 0; }; sleep 3; done; echo "backend NOT healthy"; exit 1'
}
OVERRIDE='/tmp/sentinel-rulebased.yml'
rc=0
for s in "${SCEN[@]}"; do
  echo "=================== $s ==================="
  if [ "$s" = rule_based ]; then
    remote "printf 'services:\n  backend:\n    environment:\n      NEXUS_API_KEY: \"\"\n      NEXUS_API_URL: \"\"\n' > $OVERRIDE && docker compose -f docker-compose.yml -f $OVERRIDE up -d --no-build --force-recreate --no-deps backend" || rc=1
    wait_healthy || rc=1
    remote 'curl -s http://127.0.0.1:8080/api/health | head -c 400; echo' || true
  fi
  remote "docker compose exec -T backend python -m sentinel.demo --in-process --scenario $s --auto-approve --approve-after 5" || rc=1
  if [ "$s" = rule_based ]; then
    remote "docker compose up -d --no-build --force-recreate --no-deps backend && rm -f $OVERRIDE" || rc=1
    wait_healthy || rc=1
    remote 'curl -s http://127.0.0.1:8080/api/health | head -c 400; echo' || true
  fi
done
remote 'docker compose exec -T backend python -m sentinel.demo --help >/dev/null 2>&1; docker compose ps --format "{{.Name}} {{.Status}}"' || true
exit $rc
