"""SLO engine, error budgets, burn-rate alerts and the Resilience_Score (Requirement 20).

Pure functions (no I/O) plus ``SloEngine`` which reads ``health_ok`` and ``p95_latency_ms``
samples from the database.

Definitions
- Availability SLO: a ``health_ok`` sample is good when its value >= 0.5. Objective is
  ``settings.slo_availability`` percent.
- Latency SLO: a ``p95_latency_ms`` sample is good when it is <= ``settings.slo_p95_ms``.
  The fraction of good samples must also reach ``settings.slo_availability`` percent.
- allowed bad rate = 1 - objective; error budget remaining is a fraction (and percent in
  the report); burn rate = observed bad rate / allowed bad rate.
"""
from __future__ import annotations

import math
import time
from typing import Any, Optional

from .db import Database

HEALTH_METRIC = "health_ok"
LATENCY_METRIC = "p95_latency_ms"
BURN_RATE_METHOD = "burn_rate"
SLO_AVAILABILITY = "availability"
SLO_LATENCY = "latency"
TREND_KEY = "resilience_trend"
DEFAULT_WINDOW_SECONDS = 3600.0
DEFAULT_TREND_LENGTH = 50
PREDICTIVE_METHOD = "predictive"

W_SLO, W_MTTR, W_AUTONOMY, W_PROACTIVE = 0.35, 0.25, 0.25, 0.15


# -- pure functions ----------------------------------------------------------

def _clamp01(x: float) -> float:
    if x != x:  # NaN
        return 0.0
    return min(1.0, max(0.0, float(x)))


def compliance(good: float, total: float) -> float:
    """Fraction of good events in [0, 1]; 1.0 when there are no events."""
    if total <= 0:
        return 1.0
    return _clamp01(good / total)


def error_budget_remaining(bad: float, allowed_bad: float) -> float:
    """Remaining error budget fraction: max(0, 1 - bad/allowed_bad). Non-increasing in bad."""
    bad = max(0.0, bad)
    if allowed_bad <= 0:
        return 1.0 if bad <= 0 else 0.0
    return max(0.0, 1.0 - bad / allowed_bad)


def burn_rate(observed_bad_rate: float, allowed_bad_rate: float) -> float:
    """observed_bad_rate / allowed_bad_rate (inf when nothing is allowed but errors occur)."""
    observed = max(0.0, observed_bad_rate)
    if allowed_bad_rate <= 0:
        return 0.0 if observed <= 0 else math.inf
    return observed / allowed_bad_rate


def burn_alert(burn: float, threshold: float) -> bool:
    """True iff the burn rate strictly exceeds the threshold."""
    return burn > threshold


_BUDGET_RANK = {"ok": 0, "low": 1, "exhausted": 2}


def budget_status(remaining_pct: float, low_pct: float = 25.0) -> str:
    """``exhausted`` at 0 % budget left, ``low`` below ``low_pct``, otherwise ``ok``."""
    if remaining_pct <= 0:
        return "exhausted"
    return "low" if remaining_pct < low_pct else "ok"


def mttr_score(mttr_s: Optional[float], manual_baseline_s: float) -> float:
    """max(0, 1 - mttr/baseline) clamped to [0, 1]; 1.0 when there is no MTTR."""
    if mttr_s is None:
        return 1.0
    if manual_baseline_s <= 0:
        return 1.0 if mttr_s <= 0 else 0.0
    return _clamp01(max(0.0, 1.0 - mttr_s / manual_baseline_s))


def resilience_score(slo: float, mttr_s: Optional[float], manual_baseline_s: float,
                     autonomy: float, proactive: float) -> int:
    """round(100 * (0.35*slo + 0.25*mttr_score + 0.25*autonomy + 0.15*proactive)), 0..100."""
    total = (W_SLO * _clamp01(slo) + W_MTTR * mttr_score(mttr_s, manual_baseline_s)
             + W_AUTONOMY * _clamp01(autonomy) + W_PROACTIVE * _clamp01(proactive))
    return min(100, max(0, round(100 * total)))


# -- engine ------------------------------------------------------------------

def _finite(v: float) -> float:
    return v if math.isfinite(v) else 1e9  # keep reports JSON-safe


class SloEngine:
    def __init__(self, db: Database, settings: Any, window_seconds: float = DEFAULT_WINDOW_SECONDS,
                 trend_length: int = DEFAULT_TREND_LENGTH) -> None:
        self.db = db
        self.settings = settings
        self.window_seconds = window_seconds
        self.trend_length = trend_length

    # -- per-service SLOs ----------------------------------------------------
    def _services(self, since: float) -> list[str]:
        rows = self.db.query(
            "SELECT DISTINCT service FROM metric_samples WHERE ts>=? AND metric IN (?,?) "
            "ORDER BY service", (since, HEALTH_METRIC, LATENCY_METRIC))
        return [r["service"] for r in rows]

    def _count(self, service: str, kind: str, since: float, until: float) -> tuple[int, int]:
        """(total, bad) samples of one SLO in a window."""
        metric = HEALTH_METRIC if kind == SLO_AVAILABILITY else LATENCY_METRIC
        rows = self.db.query_metric_samples(service=service, metric=metric, since=since, until=until)
        total = len(rows)
        if kind == SLO_AVAILABILITY:
            good = sum(1 for r in rows if r["value"] >= 0.5)
        else:
            good = sum(1 for r in rows if r["value"] <= self.settings.slo_p95_ms)
        return total, total - good

    def _slo(self, service: str, kind: str, since: float, until: float) -> dict[str, Any]:
        total, bad = self._count(service, kind, since, until)
        good = total - bad
        objective = float(self.settings.slo_availability)
        allowed_rate = max(0.0, 1.0 - objective / 100.0)
        observed_rate = bad / total if total else 0.0
        burn = burn_rate(observed_rate, allowed_rate)
        # Short window: the burn-rate alert needs the recent past to burn too, so it clears as soon
        # as the service has been good for the short window instead of waiting for the long window
        # (1 h) to roll over. The long window keeps feeding the budget numbers.
        short_seconds = float(self.settings.slo_short_window_seconds)
        short_total, short_bad = self._count(service, kind, max(since, until - short_seconds), until)
        short_burn = burn_rate(short_bad / short_total if short_total else 0.0, allowed_rate)
        threshold = self.settings.burn_rate_alert
        remaining_pct = 100.0 * error_budget_remaining(bad, allowed_rate * total)
        return {
            "service": service, "slo": kind, "objective": objective,
            "target_p95_ms": float(self.settings.slo_p95_ms) if kind == SLO_LATENCY else None,
            "window_seconds": self.window_seconds, "samples": total, "good": good, "bad": bad,
            "compliance": compliance(good, total),
            "error_budget_remaining_pct": remaining_pct,
            "error_budget_status": budget_status(remaining_pct, float(self.settings.slo_budget_low_pct)),
            "burn_rate": _finite(burn),
            "short_window_seconds": short_seconds, "short_samples": short_total,
            "short_burn_rate": _finite(short_burn),
            "alerting": burn_alert(burn, threshold) and burn_alert(short_burn, threshold),
        }

    @staticmethod
    def reliability(results: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        """Per-service error-budget indicator derived from ``evaluate`` results.

        A reliability signal only. It never says whether the service is up right now; that is the
        container, health check and live metrics (``status`` in /api/services).
        """
        out: dict[str, dict[str, Any]] = {}
        for r in results:
            cur = out.setdefault(r["service"], {"error_budget_remaining_pct": 100.0,
                                                "error_budget_status": "ok", "burning": False})
            if r["samples"] and r["error_budget_remaining_pct"] < cur["error_budget_remaining_pct"]:
                cur["error_budget_remaining_pct"] = r["error_budget_remaining_pct"]
            if _BUDGET_RANK[r["error_budget_status"]] > _BUDGET_RANK[cur["error_budget_status"]] and r["samples"]:
                cur["error_budget_status"] = r["error_budget_status"]
            cur["burning"] = cur["burning"] or bool(r["alerting"])
        return out

    def evaluate(self, now: Optional[float] = None, raise_alerts: bool = True) -> list[dict[str, Any]]:
        """Compute every SLO over the rolling window and raise/clear burn-rate alerts."""
        now = time.time() if now is None else now
        since = now - self.window_seconds
        results = [self._slo(svc, kind, since, now)
                   for svc in self._services(since) for kind in (SLO_AVAILABILITY, SLO_LATENCY)]
        if raise_alerts:
            for r in results:
                self._sync_alert(r, now)
        return results

    def _sync_alert(self, r: dict[str, Any], now: float) -> None:
        metric = f"slo_{r['slo']}"
        existing = self.db.query_one(
            "SELECT id FROM alerts WHERE method=? AND state='active' AND service=? AND metric=? "
            "ORDER BY id DESC LIMIT 1", (BURN_RATE_METHOD, r["service"], metric))
        if r["alerting"]:
            values = {"observed": r["burn_rate"], "baseline": float(self.settings.burn_rate_alert),
                      "last_ts": now}
            if existing:
                self.db.update("alerts", existing["id"], values)
            else:
                self.db.insert("alerts", {
                    "incident_id": None, "service": r["service"], "metric": metric,
                    "method": BURN_RATE_METHOD, "state": "active", "first_ts": now, **values})
        elif existing:
            self.db.update("alerts", existing["id"], {"state": "cleared", "last_ts": now})

    # -- resilience ----------------------------------------------------------
    def _proactive_share(self) -> float:
        row = self.db.query_one(
            "SELECT COUNT(*) AS n, SUM(CASE WHEN method=? THEN 1 ELSE 0 END) AS p "
            "FROM alerts WHERE method IS NOT ?", (PREDICTIVE_METHOD, BURN_RATE_METHOD))
        n = row["n"] if row else 0
        return (row["p"] or 0) / n if n else 0.0

    def trend(self) -> list[dict[str, Any]]:
        return list(self.db.cache_get(TREND_KEY) or [])

    def resilience(self, now: Optional[float] = None, slos: Optional[list[dict[str, Any]]] = None
                   ) -> dict[str, Any]:
        """Resilience_Score with its inputs and stored trend (last N scores in kv_cache)."""
        from . import reports  # local import: reports pulls in heavier modules

        now = time.time() if now is None else now
        slos = self.evaluate(now) if slos is None else slos
        slo_value = sum(s["compliance"] for s in slos) / len(slos) if slos else 1.0
        summ = reports.summary(self.db)
        mttr = summ.mean_time_to_recovery
        autonomy = summ.autonomous_resolution_rate
        proactive = self._proactive_share()
        baseline = float(self.settings.manual_baseline_seconds)
        score = resilience_score(slo_value, mttr, baseline, autonomy, proactive)
        trend = (self.trend() + [{"ts": now, "score": score}])[-self.trend_length:]
        self.db.cache_set(TREND_KEY, trend, now=now)
        return {"score": score, "slo_compliance": slo_value, "mean_time_to_recovery": mttr,
                "mttr_score": mttr_score(mttr, baseline), "autonomy": autonomy,
                "proactive": proactive, "trend": trend}
