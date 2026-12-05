#!/usr/bin/env bash
# Runs backend and demo service tests using backend/.venv.
# Setup once: python -m venv backend/.venv && backend/.venv/bin/python -m pip install -e "backend[dev]" -r demo/orders-api/requirements.txt -r demo/gateway/requirements.txt -r demo/requirements-dev.txt
set -u
root="$(cd "$(dirname "$0")/.." && pwd)"
if [ -x "$root/backend/.venv/bin/python" ]; then py="$root/backend/.venv/bin/python"; else py="$root/backend/.venv/Scripts/python.exe"; fi
failed=0

(cd "$root/backend" && "$py" -m pytest -q) || failed=1
for svc in orders-api gateway load-generator; do
  (cd "$root/demo" && "$py" -m pytest "$svc" -q) || failed=1
done

exit $failed
