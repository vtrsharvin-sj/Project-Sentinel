"""Verifier: confirms a recovery action worked (Requirements 6.1, 6.2, 6.3, 6.8)."""
from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

HEALTH_METRIC = "health_ok"


@dataclass
class VerificationResult:
    resolved: bool
    detail: str
    observed: dict[str, float] = field(default_factory=dict)
    health_ok: bool = False
    remaining_active_alerts: list[dict[str, Any]] = field(default_factory=list)


def _get(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


class Verifier:
    """``collector_or_probe`` is an optional callable ``(service) -> bool`` (sync or async)
    or an object exposing ``probe(service)`` / ``check_health(service)``; it is a live
    health probe in addition to the latest stored ``health_ok`` sample."""

    def __init__(self, db, detector, collector_or_probe, audit, settings,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> None:
        self.db = db
        self.detector = detector
        self.probe = collector_or_probe
        self.audit = audit
        self.settings = settings
        self._sleep = sleep

    async def _live_probe(self, service: str) -> Optional[bool]:
        p = self.probe
        if p is None:
            return None
        fn = p if callable(p) else getattr(p, "probe", None) or getattr(p, "check_health", None)
        if fn is None:
            return None
        try:
            res = fn(service)
            if inspect.isawaitable(res):
                res = await res
            return bool(res)
        except Exception:
            return False

    def _latest(self, service: str, metric: str) -> Optional[float]:
        row = self.db.query_one(
            "SELECT value FROM metric_samples WHERE service=? AND metric=? "
            "ORDER BY ts DESC, id DESC LIMIT 1", (service, metric))
        return None if row is None else float(row["value"])

    def _incident_alerts(self, incident_id: Any, incident: Any) -> list[dict[str, Any]]:
        found: dict[tuple[str, str], dict[str, Any]] = {}
        for a in _get(incident, "alerts", None) or []:
            found[(_get(a, "service"), _get(a, "metric"))] = {
                "service": _get(a, "service"), "metric": _get(a, "metric"),
                "state": _get(a, "state", "active")}
        if incident_id is not None:
            for r in self.db.query("SELECT service, metric, state FROM alerts WHERE incident_id=?",
                                   (incident_id,)):
                found[(r["service"], r["metric"])] = dict(r)
        return list(found.values())

    @staticmethod
    def _derive_target(incident: Any) -> Optional[str]:
        """Pick the service to health-check: explicit target, root candidate, first alert."""
        for key in ("target_service", "root_candidate", "service"):
            val = _get(incident, key)
            if val:
                return str(val)
        for a in _get(incident, "alerts", None) or []:
            if _get(a, "service"):
                return str(_get(a, "service"))
        return None

    async def verify(self, incident: Any, target_service: Optional[str] = None) -> VerificationResult:
        incident_id = _get(incident, "id")
        if target_service is None:
            target_service = self._derive_target(incident)
            if target_service is None and incident_id is not None:
                row = self.db.query_one("SELECT root_candidate FROM incidents WHERE id=?", (incident_id,))
                target_service = (row or {}).get("root_candidate")
            if target_service is None and incident_id is not None:
                row = self.db.query_one(
                    "SELECT service FROM alerts WHERE incident_id=? ORDER BY id LIMIT 1", (incident_id,))
                target_service = (row or {}).get("service")
            if target_service is None:
                raise ValueError("cannot derive a target service to verify; pass target_service")
        wait = float(getattr(self.settings, "stabilization_seconds", 30))
        await self._sleep(wait)

        stored = self._latest(target_service, HEALTH_METRIC)
        live = await self._live_probe(target_service)
        health_ok = stored is not None and stored >= 0.5 and live is not False

        observed: dict[str, float] = {}
        remaining: list[dict[str, Any]] = []
        for a in self._incident_alerts(incident_id, incident):
            svc, metric = a["service"], a["metric"]
            value = self._latest(svc, metric)
            if value is not None:
                observed[f"{svc}.{metric}"] = value
            active = self.detector.core.active_alert(svc, metric) is not None \
                if hasattr(self.detector, "core") else a.get("state") == "active"
            if not active and a.get("state") != "active":
                continue  # cleared
            if value is not None and self.detector.is_within_threshold(svc, metric, value):
                continue
            remaining.append({"service": svc, "metric": metric, "value": value})
        if stored is not None:
            observed[f"{target_service}.{HEALTH_METRIC}"] = stored

        resolved = health_ok and not remaining
        if resolved:
            detail = "health check passed and all alerts cleared or within thresholds"
        else:
            parts = []
            if not health_ok:
                parts.append(f"health check failing for {target_service}")
            if remaining:
                parts.append("alerts still active: " + ", ".join(
                    f"{r['service']}.{r['metric']}" for r in remaining))
            detail = "; ".join(parts)

        self.audit.append("verification", incident_id=incident_id, payload={
            "passed": resolved, "observed": observed, "health_ok": health_ok,
            "remaining_alerts": remaining, "target": target_service, "detail": detail})
        return VerificationResult(resolved, detail, observed, health_ok, remaining)
