"""Container health check for the Sentinel backend (no curl in the slim image).

Exit 0 when the API answers and, if it reports the database, the database is ok.
HTTP 401/403 count as healthy: with PUBLIC_READ_ONLY=false /api/health needs a token, and a
401 still proves that the API process is up and serving.
"""
import json
import os
import sys
import urllib.error
import urllib.request

URL = f"http://127.0.0.1:{os.environ.get('SENTINEL_PORT') or os.environ.get('PORT') or '8000'}/api/health"


def main() -> int:
    try:
        with urllib.request.urlopen(URL, timeout=3) as resp:
            body = json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        return 0 if exc.code in (401, 403) else 1
    except Exception:  # noqa: BLE001
        return 1
    return 0 if (body.get("database") or {}).get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
