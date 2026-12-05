"""Correlator: groups alerts into incidents, scores severity and ranks incidents.

Requirements 3.3-3.7, 15.3. Scoring and ranking are pure functions.
"""
from __future__ import annotations

import time
from collections.abc import Iterable, Mapping
from typing import Any, Optional

from .db import Database
from .graph import DependencyGraph
from .models import Alert, Incident

TERMINAL_STATES = ("resolved", "escalated")
PREDICTED_FACTOR = 0.6
PREDICTIVE_METHOD = "predictive"
DEFAULT_DEVIATION_THRESHOLD = 0.5  # relative deviation from baseline treated as magnitude 1


# ---- pure functions --------------------------------------------------------
def clamp(x: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def magnitude(deviations: Iterable[float], threshold: float = 1.0) -> float:
    """min(1, max deviation / threshold); 0 when there are no deviations."""
    top = max((abs(d) for d in deviations), default=0.0)
    if threshold <= 0:
        return 1.0 if top > 0 else 0.0
    return clamp(top / threshold)


def _round_half_up(x: float) -> int:
    # deterministic: avoids banker's rounding and float noise like 75.49999999999999
    return int(x + 0.5 + 1e-9)


def severity_score(mag: float, breadth: float, criticality: float, predicted: bool = False) -> int:
    """round(100*(0.5*mag+0.3*breadth+0.2*crit)), clamped 0..100.

    Predicted incidents are scaled by 0.6 and are strictly lower than the
    equivalent active score whenever that score is positive.
    """
    raw = 100 * (0.5 * clamp(mag) + 0.3 * clamp(breadth) + 0.2 * clamp(criticality))
    active = int(clamp(_round_half_up(raw), 0, 100))
    if not predicted:
        return active
    pred = int(clamp(_round_half_up(raw * PREDICTED_FACTOR), 0, 100))
    return min(pred, active - 1) if active > 0 else 0


def alert_deviation(alert: Alert) -> float:
    """Relative deviation of observed from baseline, divided by the default threshold."""
    if alert.baseline is None:
        return 1.0
    scale = max(abs(alert.baseline), 1e-9)
    return abs(alert.observed - alert.baseline) / scale / DEFAULT_DEVIATION_THRESHOLD


def rank_order(incidents: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Sort by severity desc, created_ts asc (id asc as tie-break); assign rank 1..n."""
    ordered = sorted(
        (dict(i) for i in incidents),
        key=lambda i: (-i["severity"], i["created_ts"], i.get("id") or 0),
    )
    for n, i in enumerate(ordered, start=1):
        i["rank"] = n
    return ordered


def choose_incident(open_incidents: Iterable[Mapping[str, Any]], services_of: Mapping[int, set[str]],
                    graph: DependencyGraph, service: str, predictive: bool) -> Optional[int]:
    """Id of the first open incident containing a service related to `service`."""
    for inc in sorted(open_incidents, key=lambda i: (i["created_ts"], i["id"])):
        if predictive and inc["type"] != "predicted":
            continue
        if any(graph.related(service, s) for s in services_of.get(inc["id"], ())):
            return inc["id"]
    return None


# ---- stateful correlator ---------------------------------------------------
class Correlator:
    def __init__(self, db: Database, graph: DependencyGraph,
                 criticality: Optional[Mapping[str, float]] = None) -> None:
        self.db = db
        self.graph = graph
        self._criticality = dict(criticality) if criticality else None

    # -- helpers --
    def _crit(self, service: str) -> float:
        if self._criticality and service in self._criticality:
            return self._criticality[service]
        return self.graph.node(service).criticality

    def _open_rows(self) -> list[dict[str, Any]]:
        ph = ",".join("?" * len(TERMINAL_STATES))
        return self.db.query(
            f"SELECT * FROM incidents WHERE state NOT IN ({ph}) ORDER BY created_ts, id",
            TERMINAL_STATES)

    def _alerts(self, incident_id: int) -> list[Alert]:
        return [Alert(**{k: r[k] for k in Alert.model_fields if k in r})
                for r in self.db.query("SELECT * FROM alerts WHERE incident_id=? ORDER BY id", (incident_id,))]

    def _load(self, incident_id: int) -> Incident:
        row = self.db.get("incidents", incident_id)
        fields = {k: row[k] for k in Incident.model_fields if k in row and k != "alerts"}
        inc = Incident(**fields, alerts=self._alerts(incident_id))
        return inc

    # -- public --
    def severity(self, incident: Incident, criticality: Optional[Mapping[str, float] | float] = None,
                 predicted: Optional[bool] = None) -> int:
        alerts = [a for a in incident.alerts if a.state != "cleared"] or incident.alerts
        services = {a.service for a in incident.alerts}
        if predicted is None:
            row = self.db.get("incidents", incident.id) if incident.id is not None else None
            predicted = bool(row and row.get("type") == "predicted")
        if isinstance(criticality, (int, float)):
            crit = float(criticality)
        else:
            lookup = criticality or {}
            crit = max((lookup.get(s, self._crit(s)) for s in services), default=0.0)
        total = max(len(self.graph.nodes), 1)
        return severity_score(magnitude(alert_deviation(a) for a in alerts),
                              len(services) / total, crit, predicted)

    def attach(self, alert: Alert, now: Optional[float] = None) -> Incident:
        now = time.time() if now is None else now
        predictive = alert.method == PREDICTIVE_METHOD
        rows = self._open_rows()
        services_of = {r["id"]: {a["service"] for a in
                                 self.db.query("SELECT service FROM alerts WHERE incident_id=?", (r["id"],))}
                       for r in rows}
        iid = choose_incident(rows, services_of, self.graph, alert.service, predictive)
        if iid is None:
            iid = self.db.insert("incidents", {
                "state": "open", "severity": 0, "created_ts": alert.first_ts or now,
                "type": "predicted" if predictive else "active"})
        else:
            row = next(r for r in rows if r["id"] == iid)
            if not predictive and row["type"] == "predicted":
                self.db.update("incidents", iid, {"type": "active"})
        alert.incident_id = iid
        if alert.id is None:
            alert.id = self.db.insert("alerts", {
                "incident_id": iid, "service": alert.service, "metric": alert.metric,
                "observed": alert.observed, "baseline": alert.baseline, "method": alert.method,
                "state": alert.state, "first_ts": alert.first_ts, "last_ts": alert.last_ts})
        else:
            self.db.update("alerts", alert.id, {"incident_id": iid})
        self._refresh(iid)
        self.recompute_ranks()
        return self._load(iid)

    def _refresh(self, iid: int) -> None:
        inc = self._load(iid)
        services = {a.service for a in inc.alerts}
        cands = self.graph.deepest(services)
        row = self.db.get("incidents", iid)
        self.db.update("incidents", iid, {
            "root_candidate": cands[0] if cands else None,
            "severity": self.severity(inc, predicted=row["type"] == "predicted")})

    def recompute_ranks(self) -> list[dict[str, Any]]:
        ordered = rank_order(self._open_rows())
        for r in ordered:
            self.db.update("incidents", r["id"], {"rank": r["rank"]})
        return ordered

    def rank(self, incidents: Optional[Iterable[Incident]] = None) -> list[Incident]:
        """Rank incidents (default: all open ones), persisting rank numbers."""
        if incidents is None:
            return [self._load(r["id"]) for r in self.recompute_ranks()]
        ordered = rank_order({"id": i.id, "severity": i.severity, "created_ts": i.created_ts}
                             for i in incidents)
        by_id = {i.id: i for i in incidents}
        out = []
        for r in ordered:
            inc = by_id[r["id"]]
            inc.rank = r["rank"]
            if inc.id is not None:
                self.db.update("incidents", inc.id, {"rank": inc.rank})
            out.append(inc)
        return out

    def clear_alert(self, alert_id: int, now: Optional[float] = None) -> Optional[Incident]:
        """Mark an alert cleared; resolve the incident if it is still 'open' and all alerts cleared."""
        now = time.time() if now is None else now
        a = self.db.get("alerts", alert_id)
        if a is None:
            return None
        self.db.update("alerts", alert_id, {"state": "cleared", "last_ts": now})
        iid = a["incident_id"]
        if iid is None:
            return None
        return self.close_if_cleared(iid, now)

    def close_if_cleared(self, iid: int, now: Optional[float] = None) -> Incident:
        now = time.time() if now is None else now
        row = self.db.get("incidents", iid)
        pending = self.db.query_one(
            "SELECT COUNT(*) AS n FROM alerts WHERE incident_id=? AND state!='cleared'", (iid,))["n"]
        if pending == 0 and row["state"] == "open":
            self.db.update("incidents", iid, {
                "state": "resolved", "resolved_ts": now, "ttr_seconds": now - row["created_ts"],
                "rank": None})
        elif row["state"] not in TERMINAL_STATES:
            self._refresh(iid)
        self.recompute_ranks()
        return self._load(iid)
