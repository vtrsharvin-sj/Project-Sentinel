#!/usr/bin/env bash
# Deploy Project Sentinel to the Instabox server over SSH (Requirements 12.2, 12.5, 12.10).
# Run from the repository root on your workstation (bash, Git Bash or WSL):
#
#   scripts/deploy.sh [--check] [--skip-env] [--no-publish]
#
#   --check        validate the local setup and print the plan; connect to nothing
#   --skip-env     keep the .env already on the server (do not upload it)
#   --no-publish   do not run `instabox-port publish`
#   --validate     upload, run `docker compose config` on the server and stop (nothing is built)
#
# Reads INSTABOX_SSH_HOST, INSTABOX_SSH_PORT, INSTABOX_SSH_USER from ./.env. The SSH user is
# the Instabox access token: it is used only as the ssh login name and is never echoed. It
# is not stored on the server either: the .env that is uploaded has every INSTABOX_SSH_* line
# removed.
#
# Optional environment: DEPLOY_DIR (default /data/workspace/project-sentinel), DASHBOARD_PORT
# (default: value in .env, else 8080).
#
# Steps
#   1. Stream the repository to the server as a tar archive over ssh (no .env, .git,
#      node_modules, virtualenvs, caches, databases, build output).
#   2. Upload .env separately over ssh (umask 077, replaces the file atomically) and set
#      DOCKER_GID to the server's docker group id so the non-root backend can use the socket.
#   3. Build the faulty orders-api image tag, then `docker compose up -d --build`.
#   4. `instabox-port publish <port>` and print the URL it returns.
set -euo pipefail

CHECK=0; SKIP_ENV=0; PUBLISH=1; VALIDATE=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --skip-env) SKIP_ENV=1 ;;
    --no-publish) PUBLISH=0 ;;
    --validate) VALIDATE=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
ENV_FILE=".env"
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE in $(pwd)" >&2; exit 1; }

# Read one KEY from .env without sourcing the file (values may contain shell metacharacters).
env_get() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" == \"*\" || "$line" == \'*\' ]]; then line="${line:1:${#line}-2}"; fi
  printf '%s' "$line"
}

SSH_HOST="$(env_get INSTABOX_SSH_HOST)"
SSH_PORT="$(env_get INSTABOX_SSH_PORT)"; SSH_PORT="${SSH_PORT:-22}"
SSH_USER="$(env_get INSTABOX_SSH_USER)"
DEPLOY_DIR="${DEPLOY_DIR:-/data/workspace/project-sentinel}"
PORT="${DASHBOARD_PORT:-$(env_get DASHBOARD_PORT)}"; PORT="${PORT:-8080}"

for v in SSH_HOST SSH_USER; do
  [ -n "${!v}" ] || { echo "INSTABOX_${v} is empty in $ENV_FILE" >&2; exit 1; }
done
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo "DASHBOARD_PORT must be a number" >&2; exit 1; }
case "$DEPLOY_DIR" in /*) ;; *) echo "DEPLOY_DIR must be an absolute path" >&2; exit 1 ;; esac
[[ "$DEPLOY_DIR" =~ ^[A-Za-z0-9_./-]+$ ]] || { echo "DEPLOY_DIR has unsupported characters" >&2; exit 1; }

SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o BatchMode=yes
          -o ServerAliveInterval=30 -o ServerAliveCountMax=10 -o LogLevel=ERROR)
TARGET="${SSH_USER}@${SSH_HOST}"

echo "Target:    ${SSH_HOST}:${SSH_PORT} (login hidden)"
echo "Directory: ${DEPLOY_DIR}"
echo "Dashboard: host port ${PORT}"
echo "Upload .env: $([ "$SKIP_ENV" -eq 1 ] && echo no || echo 'yes, without INSTABOX_SSH_*')"

if [ "$CHECK" -eq 1 ]; then
  for f in docker-compose.yml backend/Dockerfile dashboard/Dockerfile dashboard/nginx.conf config/services.yaml; do
    [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
  done
  command -v ssh >/dev/null && command -v tar >/dev/null || { echo "ssh and tar are required" >&2; exit 1; }
  echo "Check passed. Nothing was sent."
  exit 0
fi

# The Instabox ssh gateway can drop the output of very short commands: finish with a sleep.
# $1 is the remote script. Its exit status is preserved.
rsh() {
  ssh "${SSH_OPTS[@]}" "$TARGET" "bash -c $(printf '%q' "$1"); rc=\$?; sleep 2; exit \$rc"
}

echo "== 1/4 connect"
rsh 'echo "connected to $(hostname); docker $(docker --version | cut -d" " -f3 | tr -d ,)"'

echo "== 2/4 upload repository"
rsh "mkdir -p '$DEPLOY_DIR'"
# Replace the code directories (they come from git) but never touch .env or Docker volumes.
rsh "cd '$DEPLOY_DIR' && rm -rf backend dashboard demo config docs scripts"
tar czf - \
  --exclude='.env' --exclude='.env.local' --exclude='.env.production' \
  --exclude='.git' --exclude='.kiro' --exclude='.deploy-logs' --exclude='.idea' --exclude='.vscode' \
  --exclude='node_modules' --exclude='.venv' --exclude='venv' \
  --exclude='__pycache__' --exclude='*.pyc' --exclude='.pytest_cache' --exclude='.hypothesis' \
  --exclude='*.egg-info' --exclude='dashboard/dist' --exclude='dashboard/dist-e2e' --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' \
  . \
  | ssh "${SSH_OPTS[@]}" "$TARGET" "tar xzf - -C '$DEPLOY_DIR'; rc=\$?; sleep 2; exit \$rc"

echo "== 3/4 upload .env and configure"
if [ "$SKIP_ENV" -eq 0 ]; then
  # Secrets travel only inside the ssh channel. The ssh login and token are filtered out.
  grep -v -E '^[[:space:]]*(export[[:space:]]+)?INSTABOX_SSH_' "$ENV_FILE" \
    | ssh "${SSH_OPTS[@]}" "$TARGET" \
        "umask 077; cat > '$DEPLOY_DIR/.env.upload' && mv '$DEPLOY_DIR/.env.upload' '$DEPLOY_DIR/.env'; rc=\$?; sleep 2; exit \$rc"
fi
rsh "cd '$DEPLOY_DIR' && [ -f .env ] || { echo '.env is missing on the server' >&2; exit 1; }
  gid=\$(getent group docker | cut -d: -f3)
  if [ -n \"\$gid\" ]; then
    sed -i '/^DOCKER_GID=/d' .env
    [ -n \"\$(tail -c1 .env)\" ] && echo >> .env
    echo \"DOCKER_GID=\$gid\" >> .env
    echo \"docker group id: \$gid\"
  fi
  chmod 600 .env"

if [ "$VALIDATE" -eq 1 ]; then
  echo "== validate compose files on the server"
  rsh "cd '$DEPLOY_DIR' && docker compose config -q && echo 'docker compose config: OK' && docker compose config --services"
  exit 0
fi

echo "== 4/4 build and start"
rsh "cd '$DEPLOY_DIR' && docker compose config -q && docker compose --profile build-only build orders-api-faulty && docker compose up -d --build && docker compose ps"

if [ "$PUBLISH" -eq 1 ]; then
  echo "== publish dashboard port ${PORT}"
  rsh "instabox-port publish ${PORT}" || echo "instabox-port publish failed (already published?). Run 'instabox-port list' on the server."
fi

echo
echo "Done. Verify with:  SENTINEL_URL=<published url> scripts/smoke_test.sh"
echo "Add the published HTTPS origin to the Clerk allowed origins and redirect URLs."
