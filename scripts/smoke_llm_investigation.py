"""Live smoke test: real Investigator + real LLMClient on a synthetic incident.

Not part of the unit suite. Usage (from repo root):
    backend/.venv/Scripts/python scripts/smoke_llm_investigation.py [--runs N]
The API key is never printed. Exit code 0 only if every run used source=llm.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from sentinel.audit import AuditLog  # noqa: E402
from sentinel.config import load_settings  # noqa: E402
from sentinel.db import Database  # noqa: E402
from sentinel.investigator import Investigator  # noqa: E402
from sentinel.llm import LLMClient  # noqa: E402


def build_incident(db: Database, now: float) -> int:
    for i in range(30):
        ts = now - 150 + i * 5
        spike = i >= 18
        db.insert_metric_sample(ts, "orders-api", "latency_p95_ms", 1800 + i * 40 if spike else 120 + (i % 3) * 5)
        db.insert_metric_sample(ts, "orders-api", "cpu_percent", 35 + (i % 4))
        db.insert_metric_sample(ts, "orders-api", "error_rate", 0.12 if spike else 0.0)
    for i, (sev, msg) in enumerate([
        ("info", "GET /orders 200 in 118ms"),
        ("warning", "db pool wait 1.9s (pool=10 in_use=10)"),
        ("error", "POST /orders slow: query took 2300ms on postgres"),
        ("error", "timeout acquiring db connection after 2000ms"),
        ("warning", "request queue length 48"),
    ]):
        db.insert_log_line(now - 60 + i * 8, "orders-api", sev, msg)
    db.insert_event(now - 70, "orders-api", "slow_query_detected", {"table": "orders"})
    iid = db.insert("incidents", {"state": "open", "severity": 2, "created_ts": now - 55})
    db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "latency_p95_ms",
                         "observed": 2500.0, "baseline": 125.0, "method": "zscore", "state": "firing",
                         "first_ts": now - 60, "last_ts": now - 5})
    return iid


async def one_run(settings, n: int) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        db = Database(Path(tmp) / "smoke.db")
        try:
            now = time.time()
            iid = build_incident(db, now)
            audit = AuditLog(db)
            llm = LLMClient(settings, audit, timeout=30.0)
            await llm.discover_model()
            inv = Investigator(db, audit, llm, settings=settings, llm_timeout=90.0)
            t0 = time.monotonic()
            res = await inv.investigate(iid)
            latency = time.monotonic() - t0
            notes = [json.loads(r["payload_json"]).get("message") for r in
                     db.query("SELECT payload_json FROM audit_log WHERE incident_id=?", (iid,))
                     if json.loads(r["payload_json"]).get("message")]
            out = {
                "run": n, "source": res.source, "model": res.model, "latency_s": round(latency, 2),
                "confidence": round(res.report.confidence, 3), "verified_evidence": len(res.report.evidence),
                "category": res.report.category.value, "action": res.report.recommended_action_type.value,
                "notes": notes,
            }
            return out
        finally:
            db.close()


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=1)
    args = ap.parse_args()
    settings = load_settings(ROOT / ".env")
    print(f"credentials_present={not settings.rule_based_mode} configured_model={settings.nexus_model}")
    ok = 0
    for n in range(1, args.runs + 1):
        r = await one_run(settings, n)
        print(json.dumps(r))
        ok += r["source"] == "llm" and r["verified_evidence"] > 0
    print(f"llm_verified_runs={ok}/{args.runs}")
    return 0 if ok == args.runs else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
