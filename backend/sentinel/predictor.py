"""Predictor: linear-trend time-to-limit estimation and predictive alerts.

``time_to_limit`` is a pure ordinary-least-squares fit. ``Predictor`` applies it to
the resource metrics in the database and keeps one active ``method='prediction'``
alert per (service, metric) while the trend is rising and the estimated time to
limit is under the horizon. The alert's ``observed`` field holds the current value
and ``baseline`` holds the estimated seconds to limit.
"""
from __future__ import annotations

import time
from typing import Optional, Sequence

from .config import Settings
from .db import Database

MIN_SAMPLES = 60
PREDICTION_METHOD = "prediction"

# metric name -> limit. Connection limits are a default (Postgres max_connections).
DEFAULT_LIMITS: dict[str, float] = {
    "cpu_percent": 100.0,
    "memory_percent": 100.0,
    "disk_percent": 100.0,
    "connections": 100.0,
    "connection_count": 100.0,
    "db_connections": 100.0,
}


def time_to_limit(
    timestamps: Sequence[float],
    values: Sequence[float],
    limit: float,
    window: Optional[int] = None,
) -> tuple[float, Optional[float]]:
    """OLS fit over the last ``window`` samples (all if None).

    Returns ``(slope_per_second, eta_seconds)``. ``eta_seconds`` is
    ``(limit - current) / slope`` (floored at 0) for a positive slope, else None.
    Fewer than two usable points give slope 0.0 and None.
    """
    n_all = min(len(timestamps), len(values))
    ts = list(timestamps[:n_all])
    vs = list(values[:n_all])
    if window is not None and window > 0:
        ts, vs = ts[-window:], vs[-window:]
    n = len(ts)
    if n < 2:
        return 0.0, None
    t0 = ts[-1]  # centre on the latest time for numerical stability
    xs = [t - t0 for t in ts]
    mx = sum(xs) / n
    my = sum(vs) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 0:
        return 0.0, None
    slope = sum((x - mx) * (y - my) for x, y in zip(xs, vs)) / sxx
    if slope <= 0:
        return slope, None
    return slope, max(0.0, (limit - vs[-1]) / slope)


class Predictor:
    def __init__(self, db: Database, settings: Settings, limits: Optional[dict[str, float]] = None) -> None:
        self.db = db
        self.settings = settings
        self.limits = dict(DEFAULT_LIMITS if limits is None else limits)

    @property
    def horizon_seconds(self) -> float:
        return self.settings.predict_horizon_minutes * 60.0

    def predict(self, service: str, metric: str) -> Optional[dict]:
        """Prediction for one series, or None if history is short or the trend is not rising."""
        limit = self.limits.get(metric)
        if limit is None:
            return None
        n = max(self.settings.predict_window, MIN_SAMPLES)
        rows = self.db.query(
            "SELECT ts, value FROM metric_samples WHERE service=? AND metric=? "
            "ORDER BY ts DESC, id DESC LIMIT ?",
            (service, metric, n),
        )
        if len(rows) < MIN_SAMPLES:
            return None
        rows.reverse()
        ts = [r["ts"] for r in rows]
        vs = [r["value"] for r in rows]
        slope, eta = time_to_limit(ts, vs, limit, self.settings.predict_window)
        if eta is None or slope <= 0:
            return None
        return {"service": service, "metric": metric, "current": vs[-1], "limit": limit,
                "slope": slope, "eta_seconds": eta, "last_ts": ts[-1]}

    def evaluate(self, now: Optional[float] = None) -> list[dict]:
        """Raise, update or clear predictive alerts. Returns the active predictions."""
        now = time.time() if now is None else now
        names = list(self.limits)
        marks = ",".join("?" * len(names))
        series = self.db.query(
            f"SELECT DISTINCT service, metric FROM metric_samples WHERE metric IN ({marks})", names
        ) if names else []
        active: list[dict] = []
        raised: set[tuple[str, str]] = set()
        for s in series:
            p = self.predict(s["service"], s["metric"])
            if p is None or p["eta_seconds"] >= self.horizon_seconds:
                continue
            raised.add((p["service"], p["metric"]))
            active.append(p)
            existing = self.db.query_one(
                "SELECT id FROM alerts WHERE method=? AND state='active' AND service=? AND metric=? "
                "ORDER BY id DESC LIMIT 1",
                (PREDICTION_METHOD, p["service"], p["metric"]),
            )
            if existing:
                self.db.update("alerts", existing["id"], {
                    "observed": p["current"], "baseline": p["eta_seconds"], "last_ts": now})
            else:
                self.db.insert("alerts", {
                    "service": p["service"], "metric": p["metric"], "observed": p["current"],
                    "baseline": p["eta_seconds"], "method": PREDICTION_METHOD, "state": "active",
                    "first_ts": now, "last_ts": now})
        for a in self.db.query(
            "SELECT id, service, metric FROM alerts WHERE method=? AND state='active'",
            (PREDICTION_METHOD,),
        ):
            if (a["service"], a["metric"]) not in raised:
                self.db.update("alerts", a["id"], {"state": "cleared", "last_ts": now})
        return active

    def list_predictions(self) -> list[dict]:
        """Active predictive alerts for GET /predictions, soonest first."""
        rows = self.db.query(
            "SELECT * FROM alerts WHERE method=? AND state='active' ORDER BY baseline ASC, id ASC",
            (PREDICTION_METHOD,),
        )
        return [{
            "id": r["id"], "incident_id": r["incident_id"], "service": r["service"],
            "metric": r["metric"], "type": "predicted", "current": r["observed"],
            "eta_seconds": r["baseline"], "first_ts": r["first_ts"], "last_ts": r["last_ts"],
        } for r in rows]
