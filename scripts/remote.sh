#!/usr/bin/env bash
# Run one command on the Instabox server inside the deployment directory.
#
#   scripts/remote.sh 'docker compose ps'
#
# Same connection rules as scripts/deploy.sh: login read from ./.env (INSTABOX_SSH_*), never
# printed; the command is wrapped so the ssh gateway does not drop short outputs.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$#" -ge 1 ] || { echo "usage: scripts/remote.sh '<command>'" >&2; exit 2; }
get() {
  local l; l="$(grep -E "^[[:space:]]*$1=" .env | tail -n 1 || true)"; l="${l#*=}"; printf '%s' "${l%$'\r'}"
}
HOST="$(get INSTABOX_SSH_HOST)"; PORT="$(get INSTABOX_SSH_PORT)"; USER_="$(get INSTABOX_SSH_USER)"
DIR="${DEPLOY_DIR:-/data/workspace/project-sentinel}"
script="cd '$DIR' && $*"
ssh -p "${PORT:-22}" -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o LogLevel=ERROR \
  -o ServerAliveInterval=30 "${USER_}@${HOST}" \
  "bash -c $(printf '%q' "$script"); rc=\$?; sleep 2; exit \$rc"
