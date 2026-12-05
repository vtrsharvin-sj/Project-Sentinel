"""Prometheus text exposition for ``GET /metrics/prometheus``.

Uses ``prometheus-client`` with a dedicated CollectorRegistry. Database-derived
series are produced at scrape time; the LLM latency histogram accumulates in
process through ``record_llm_latency``.

Service health is read from the latest ``metric_samples`` row per service whose
metric is ``up``, ``health`` or ``health_up`` (1 = healthy).
"""
from __future__ import annotations

import threading
from typing import Any, Iterator, Optional

from prometheus_client import CollectorRegistry, Histogram, generate_latest
from prometheus_client.core import CounterMetricFamily, GaugeMetricFamily

from .db import Database

HEALTH_METRICS = ("up", "health", "health_up")
CLOSED_STATES = ("resolved", "closed")
LATENCY_BUCKETS = (0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60)

REGISTRY = CollectorRegistry(auto_describe=False)
_LLM_LATENCY = Histogram(
    "sentinel_llm_call_latency_seconds",
    "Latency of LLM calls in seconds",
    buckets=LATENCY_BUCKETS,
    registry=REGISTRY,
)


def record_llm_latency(seconds: float) -> None:
    """Observe one LLM call duration. Negative or non-numeric values are ignored."""
    try:
        value = float(seconds)
    except (TypeError, ValueError):
        return
    if value >= 0:
        _LLM_LATENCY.observe(value)


def _llm_available(llm_status: Any) -> float:
    if llm_status is None:
        return 0.0
    if isinstance(llm_status, bool):
        return 1.0 if llm_status else 0.0
    if isinstance(llm_status, dict):
        if "available" in llm_status:
            return 1.0 if llm_status["available"] else 0.0
        return 1.0 if llm_status.get("mode") == "llm" else 0.0
    if hasattr(llm_status, "available"):
        return 1.0 if llm_status.available else 0.0
    return 1.0 if llm_status else 0.0


class _DbCollector:
    """Collector reading the current database snapshot. Bound per render."""

    def __init__(self) -> None:
        self.db: Optional[Database] = None
        self.llm_status: Any = None

    def collect(self) -> Iterator[Any]:
        db = self.db
        if db is None:
            return
        up = GaugeMetricFamily("sentinel_service_up", "1 if the managed service is healthy", labels=["service"])
        marks = ",".join("?" * len(HEALTH_METRICS))
        rows = db.query(
            f"SELECT service, value FROM metric_samples WHERE id IN ("
            f"SELECT MAX(id) FROM metric_samples WHERE metric IN ({marks}) GROUP BY service) "
            f"ORDER BY service",
            HEALTH_METRICS,
        )
        for r in rows:
            up.add_metric([r["service"]], 1.0 if r["value"] >= 1 else 0.0)
        yield up

        open_inc = GaugeMetricFamily("sentinel_open_incidents", "Open incidents by state", labels=["state"])
        marks = ",".join("?" * len(CLOSED_STATES))
        for r in db.query(
            f"SELECT state, COUNT(*) AS n FROM incidents WHERE state NOT IN ({marks}) "
            f"GROUP BY state ORDER BY state",
            CLOSED_STATES,
        ):
            open_inc.add_metric([r["state"]], r["n"])
        yield open_inc

        actions = CounterMetricFamily("sentinel_actions", "Recovery actions by type and status",
                                      labels=["type", "status"])
        for r in db.query("SELECT type, status, COUNT(*) AS n FROM actions GROUP BY type, status "
                          "ORDER BY type, status"):
            actions.add_metric([r["type"], r["status"]], r["n"])
        yield actions

        mttr = db.query_one(
            "SELECT AVG(ttr_seconds) AS m FROM incidents WHERE ttr_seconds IS NOT NULL"
        )
        yield GaugeMetricFamily("sentinel_mttr_seconds", "Mean time to recovery in seconds",
                                value=float(mttr["m"]) if mttr and mttr["m"] is not None else 0.0)
        yield GaugeMetricFamily("sentinel_llm_available", "1 if the LLM is available",
                                value=_llm_available(self.llm_status))


_COLLECTOR = _DbCollector()
REGISTRY.register(_COLLECTOR)
_LOCK = threading.Lock()


def render_metrics(db: Database, llm_status: Any = None) -> bytes:
    """Return the Prometheus text exposition for the current state."""
    with _LOCK:
        _COLLECTOR.db, _COLLECTOR.llm_status = db, llm_status
        try:
            return generate_latest(REGISTRY)
        finally:
            _COLLECTOR.db, _COLLECTOR.llm_status = None, None
