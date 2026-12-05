"""Business value calculator (Requirements 24.3, 24.4, 24.5).

downtime_cost = duration_minutes * cost_per_minute
downtime_avoided = max(0, manual_baseline_seconds - ttr_seconds)
"""
from __future__ import annotations

import time
from typing import Any, Optional

from . import reports
from .db import Database


def downtime_cost(duration_seconds: float, cost_per_minute: float) -> float:
    """Non-negative, linear in duration."""
    return max(0.0, duration_seconds) / 60.0 * max(0.0, cost_per_minute)


def downtime_avoided(manual_baseline_seconds: float, ttr_seconds: float) -> float:
    return max(0.0, manual_baseline_seconds - ttr_seconds)


class ValueCalculator:
    def __init__(self, db: Database, settings: Any) -> None:
        self.db = db
        self.settings = settings

    def _duration(self, inc: dict[str, Any], now: float) -> float:
        if inc.get("ttr_seconds") is not None:
            return float(inc["ttr_seconds"])
        end = inc.get("resolved_ts")
        return max(0.0, float(end if end is not None else now) - float(inc["created_ts"]))

    def incident_value(self, inc: dict[str, Any], now: Optional[float] = None) -> dict[str, Any]:
        now = time.time() if now is None else now
        duration = self._duration(inc, now)
        cost = downtime_cost(duration, self.settings.cost_per_minute)
        avoided = (downtime_avoided(self.settings.manual_baseline_seconds, duration)
                   if inc["state"] == "resolved" else 0.0)
        return {"incident_id": inc["id"], "state": inc["state"],
                "duration_seconds": duration, "downtime_cost": cost, "downtime_avoided": avoided}

    def summary(self, now: Optional[float] = None) -> dict[str, Any]:
        now = time.time() if now is None else now
        rows = self.db.query("SELECT * FROM incidents ORDER BY id")
        incidents = [self.incident_value(r, now) for r in rows]
        rec = reports.summary(self.db)
        return {
            "cost_per_minute": self.settings.cost_per_minute,
            "manual_baseline_seconds": self.settings.manual_baseline_seconds,
            "incidents": incidents,
            "total_downtime_avoided_seconds": sum(i["downtime_avoided"] for i in incidents),
            "total_cost_incurred": sum(i["downtime_cost"] for i in incidents),
            "autonomous_resolution_rate": rec.autonomous_resolution_rate,
            "mttd_seconds": rec.mean_time_to_detect,
            "mttr_seconds": rec.mean_time_to_recovery,
        }
