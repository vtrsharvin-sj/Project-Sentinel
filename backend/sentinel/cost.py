"""Cost_Optimizer: advisory over-provisioning and idle-service recommendations.

Compares average and peak CPU and memory use over a period with each service's
resource limit. It only reads metrics and returns recommendations; it never
changes a container.

``resource_limits`` maps service -> {"cpu_percent": limit, "memory_bytes": limit}.
CPU is in the collector's unit (100 per core).
"""
from __future__ import annotations

import time
from typing import Any, Mapping, Optional

from .config import Settings
from .db import Database

# resource name -> metric name
RESOURCE_METRICS = {"cpu_percent": "cpu_percent", "memory_bytes": "memory_bytes"}
RATE_METRIC = "request_rate"

DEFAULT_PERIOD_SECONDS = 3600.0
DEFAULT_HEADROOM = 0.5          # proposed limit = peak * (1 + headroom)
IDLE_CPU_PERCENT = 1.0          # "near-zero" CPU
IDLE_REQUEST_RATE = 0.01        # "no requests"
MIN_LIMITS = {"cpu_percent": 10.0, "memory_bytes": 32 * 1024 * 1024}


class CostOptimizer:
    def __init__(
        self,
        db: Database,
        settings: Settings,
        resource_limits: Mapping[str, Mapping[str, float]],
        period_seconds: float = DEFAULT_PERIOD_SECONDS,
        headroom: float = DEFAULT_HEADROOM,
    ) -> None:
        self.db = db
        self.settings = settings
        self.resource_limits = {s: dict(v) for s, v in resource_limits.items()}
        self.period_seconds = period_seconds
        self.headroom = headroom

    # -- data ------------------------------------------------------------
    def _stats(self, service: str, metric: str, now: float) -> Optional[dict[str, float]]:
        row = self.db.query_one(
            "SELECT AVG(value) AS avg, MAX(value) AS peak, COUNT(*) AS n FROM metric_samples "
            "WHERE service=? AND metric=? AND ts>=? AND ts<=?",
            (service, metric, now - self.period_seconds, now),
        )
        if not row or not row["n"]:
            return None
        return {"avg": float(row["avg"]), "peak": float(row["peak"]), "samples": int(row["n"])}

    def utilization(self, service: str, now: Optional[float] = None) -> dict[str, Any]:
        """Average and peak use per resource against its limit, for the dashboard."""
        now = time.time() if now is None else now
        limits = self.resource_limits.get(service, {})
        resources: dict[str, Any] = {}
        for res, metric in RESOURCE_METRICS.items():
            st = self._stats(service, metric, now)
            limit = limits.get(res)
            entry: dict[str, Any] = {"limit": limit, "avg": None, "peak": None,
                                     "avg_pct": None, "peak_pct": None}
            if st:
                entry["avg"], entry["peak"] = st["avg"], st["peak"]
                if limit:
                    entry["avg_pct"] = st["avg"] / limit * 100.0
                    entry["peak_pct"] = st["peak"] / limit * 100.0
            resources[res] = entry
        rate = self._stats(service, RATE_METRIC, now)
        return {
            "service": service,
            "period_seconds": self.period_seconds,
            "resources": resources,
            "request_rate": {"avg": rate["avg"], "peak": rate["peak"]} if rate else None,
        }

    def utilization_all(self, now: Optional[float] = None) -> list[dict[str, Any]]:
        return [self.utilization(s, now) for s in self.resource_limits]

    # -- recommendations -------------------------------------------------
    def _proposed(self, res: str, peak: float, limit: float) -> float:
        return min(limit, max(MIN_LIMITS[res], peak * (1.0 + self.headroom)))

    def is_idle(self, service: str, now: float) -> bool:
        cpu = self._stats(service, "cpu_percent", now)
        rate = self._stats(service, RATE_METRIC, now)
        if cpu is None or rate is None:
            return False
        return rate["peak"] <= IDLE_REQUEST_RATE and cpu["peak"] <= IDLE_CPU_PERCENT

    def recommendations(self, now: Optional[float] = None) -> list[dict[str, Any]]:
        """Advisory recommendations. Applies nothing."""
        now = time.time() if now is None else now
        frac = self.settings.overprovision_peak_fraction
        out: list[dict[str, Any]] = []
        for service, limits in self.resource_limits.items():
            idle = self.is_idle(service, now)
            for res, metric in RESOURCE_METRICS.items():
                limit = limits.get(res)
                st = self._stats(service, metric, now)
                if not limit or limit <= 0 or st is None:
                    continue
                over = st["peak"] < frac * limit
                if not (over or idle):
                    continue
                proposed = self._proposed(res, st["peak"], limit)
                out.append({
                    "service": service,
                    "resource": res,
                    "kind": "idle" if idle else "over_provisioned",
                    "over_provisioned": over,
                    "idle": idle,
                    "observed": {"avg": st["avg"], "peak": st["peak"], "samples": st["samples"]},
                    "current_limit": limit,
                    "proposed_limit": proposed,
                    "estimated_saving_percent": max(0.0, (limit - proposed) / limit * 100.0),
                    "period_seconds": self.period_seconds,
                    "applied": False,
                })
        return out
