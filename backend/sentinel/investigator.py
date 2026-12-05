"""Investigator: builds the incident context, asks the LLM for a Root_Cause_Report,
verifies cited evidence and falls back to the Rule_Based_Analyzer.

``verify_evidence`` is a pure function (no I/O) so it can be property-tested.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

from . import analyzer as rb
from .audit import STATE_CHANGE, AuditLog
from .db import Database
from .llm import LLMUnavailable, redact
from .report import ReportParseError, RootCauseReport, parse_report

log = logging.getLogger(__name__)

EVIDENCE_WINDOW_SECONDS = 300.0   # first alert minus 5 minutes
LLM_TIMEOUT_SECONDS = 30.0
MAX_SCHEMA_ATTEMPTS = 2           # first try + one retry
MAX_SIMILAR = 3
SAMPLES_PER_SERIES = 10
LOG_LINES_PER_SERVICE = 15
MAX_EVENTS = 20
TOP_TEMPLATES = 5

SOURCE_LLM = "llm"
SOURCE_RULE_BASED = "rule_based"

SYSTEM = (
    "You are the Investigator of an incident response system. Given the JSON context, identify the "
    "root cause of the incident. Respond with one JSON object with exactly these keys: "
    '"root_cause" (string), "category" (one of cpu_saturation, memory_exhaustion, latency, crash, '
    'dependency_failure, bad_deployment, unknown), "affected_service" (string), "confidence" '
    '(number 0..1), "evidence" (list of evidence ids), "recommended_action_type" (one of restart, '
    "scale, rollback, isolate). Cite evidence only by the ids present in the context: "
    "m:<id> for metric samples, l:<id> for log lines, e:<id> for events. Never invent ids. "
    "Category guide: use dependency_failure, with affected_service set to the failing dependency "
    "(the deepest service in dependency_graph), when that service is down or failing and services "
    "that depend on it report errors; use crash only when a service is down and nothing it depends "
    "on is failing; use bad_deployment when errors start right after a deployment event."
)

_ID_RE = re.compile(r"^([mle]):(\d+)$")
_TABLES = {"m": "metric_samples", "l": "log_lines", "e": "events"}

# lookup(evidence_id) -> timestamp of the stored row, or None when it does not exist
StoreLookup = Callable[[str], Optional[float]]


@dataclass
class InvestigationResult:
    report: RootCauseReport
    source: str          # "llm" | "rule_based"
    model: Optional[str]
    report_id: Optional[int] = None


# -- pure evidence verification -------------------------------------------

def verify_evidence(
    report: RootCauseReport,
    store_lookup: StoreLookup,
    window_start: Optional[float] = None,
    window_end: Optional[float] = None,
) -> Optional[RootCauseReport]:
    """Drop evidence ids that are missing or outside the window.

    Confidence is multiplied by kept/cited (never increases). Returns None when no
    verified evidence remains (the report must then be discarded).
    """
    cited = list(dict.fromkeys(report.evidence))  # unique, order preserved
    kept: list[str] = []
    for eid in cited:
        ts = store_lookup(eid)
        if ts is None:
            continue
        if window_start is not None and ts < window_start:
            continue
        if window_end is not None and ts > window_end:
            continue
        kept.append(eid)
    if not kept:
        return None
    factor = len(kept) / len(cited)
    return report.model_copy(update={
        "evidence": kept,
        "confidence": max(0.0, min(report.confidence, report.confidence * factor)),
    })


# -- investigator ---------------------------------------------------------

class Investigator:
    def __init__(self, db: Database, audit: AuditLog, llm: Any, analyzer: Any = None,
                 knowledge: Any = None, log_analyzer: Any = None, graph: Any = None,
                 settings: Any = None, *, clock: Callable[[], float] = time.time,
                 llm_timeout: float = LLM_TIMEOUT_SECONDS) -> None:
        self.db = db
        self.audit = audit
        self.llm = llm
        self.analyzer = analyzer if analyzer is not None else rb
        self.knowledge = knowledge
        self.log_analyzer = log_analyzer
        self.graph = graph
        self.settings = settings
        self._clock = clock
        self._timeout = llm_timeout

    # -- public --
    async def investigate(self, incident: Any) -> InvestigationResult:
        iid, alerts = await self.db.run(self._load_incident, incident)
        now = self._clock()
        first = min((a["first_ts"] for a in alerts), default=now)
        start = first - EVIDENCE_WINDOW_SECONDS

        result: Optional[InvestigationResult] = None
        if getattr(self.llm, "available", True):
            context = await self.db.run(self._build_context, iid, alerts, start, now)
            report = await self._ask_llm(iid, context)
            if report is not None:
                verified = await self.db.run(self._verify, report, start, now)
                if verified is not None:
                    result = InvestigationResult(verified, SOURCE_LLM, getattr(self.llm, "model", None))
                else:
                    self._audit_note(iid, "llm report discarded: no verifiable evidence")
        if result is None:
            rule = await self.db.run(self._rule_based, alerts, start, now)
            result = InvestigationResult(rule, SOURCE_RULE_BASED, None)

        await self.db.run(self._store, iid, result, now)
        return result

    # -- loading --
    def _load_incident(self, incident: Any) -> tuple[Optional[int], list[dict[str, Any]]]:
        if isinstance(incident, int):
            iid = incident
        elif isinstance(incident, Mapping):
            iid = incident.get("id")
        else:
            iid = getattr(incident, "id", None)
        if iid is not None:
            rows = self.db.query("SELECT * FROM alerts WHERE incident_id=? ORDER BY id", (iid,))
            if rows:
                return iid, rows
        alerts = incident.get("alerts") if isinstance(incident, Mapping) else getattr(incident, "alerts", None)
        out = []
        for a in alerts or []:
            out.append(dict(a) if isinstance(a, Mapping) else a.model_dump())
        return iid, out

    # -- context --
    def _build_context(self, iid: Optional[int], alerts: list[dict[str, Any]],
                       start: float, now: float) -> dict[str, Any]:
        services = sorted({a["service"] for a in alerts})
        ctx: dict[str, Any] = {
            "incident_id": iid,
            "alerts": [{k: a.get(k) for k in ("service", "metric", "observed", "baseline", "method",
                                              "state", "first_ts", "last_ts")} for a in alerts],
            "metrics": [], "logs": [], "log_templates": [], "events": [],
            "dependency_graph": self._graph_slice(services),
            "similar_incidents": [],
        }
        for svc in services:
            series: dict[str, list[dict[str, Any]]] = {}
            for r in self.db.query_metric_samples(service=svc, since=start, until=now):
                series.setdefault(r["metric"], []).append(r)
            for metric, rows in sorted(series.items()):
                ctx["metrics"].append({
                    "service": svc, "metric": metric,
                    "samples": [{"id": f"m:{r['id']}", "ts": r["ts"], "value": r["value"]}
                                for r in rows[-SAMPLES_PER_SERIES:]],
                })
            lines = self.db.query(
                "SELECT id, ts, severity, message FROM log_lines WHERE service=? AND ts>=? AND ts<=? "
                "ORDER BY ts DESC, id DESC LIMIT ?", (svc, start, now, LOG_LINES_PER_SERVICE))
            for r in reversed(lines):
                ctx["logs"].append({"id": f"l:{r['id']}", "service": svc, "ts": r["ts"],
                                    "severity": r["severity"], "message": r["message"][:300]})
            if self.log_analyzer is not None:
                try:
                    for t in self.log_analyzer.top_templates(svc, start, now, "count", TOP_TEMPLATES):
                        ctx["log_templates"].append({k: t[k] for k in ("service", "template", "count", "growth")})
                except Exception:  # noqa: BLE001
                    log.exception("top_templates failed")
        ev_services = set(services)
        ev_services |= {r for s in services for r in self._related(s)}
        ev = self.db.query("SELECT * FROM events WHERE ts>=? AND ts<=? ORDER BY ts DESC, id DESC LIMIT ?",
                           (start, now, MAX_EVENTS * 3))
        ctx["events"] = [{"id": f"e:{e['id']}", "ts": e["ts"], "service": e["service"], "type": e["type"],
                          "detail": (e["detail"] or "")[:200]}
                         for e in ev if e["service"] in ev_services][:MAX_EVENTS]
        if self.knowledge is not None and alerts:
            ctx["similar_incidents"] = self._similar(iid, alerts)
        return ctx

    def _related(self, service: str) -> set[str]:
        try:
            return self.graph.ancestors(service) | self.graph.descendants(service)
        except Exception:  # noqa: BLE001 - graph missing or service unknown
            return set()

    def _graph_slice(self, services: list[str]) -> dict[str, Any]:
        if self.graph is None:
            return {"services": [], "edges": []}
        keep = set(services)
        for s in services:
            keep |= self._related(s)
        try:
            data = self.graph.to_dict()
        except Exception:  # noqa: BLE001
            return {"services": sorted(keep), "edges": []}
        return {
            "services": [{"id": n["id"], "health": n.get("health"), "depth": n.get("depth")}
                         for n in data["nodes"] if n["id"] in keep],
            "edges": [{"from": e["source"], "to": e["target"]} for e in data["edges"]
                      if e["source"] in keep and e["target"] in keep],
        }

    def _similar(self, iid: Optional[int], alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        sig = sorted({f"{a['service']}:{a['metric']}" for a in alerts})
        try:
            rows = self.knowledge.find_similar(
                {"incident_id": iid, "service": alerts[0]["service"], "signature": sig}, MAX_SIMILAR)
        except Exception:  # noqa: BLE001
            log.exception("knowledge lookup failed")
            return []
        return [{"service": r.get("service"), "category": r.get("category"),
                 "root_cause": r.get("root_cause"), "action": r.get("action"),
                 "outcome": r.get("outcome"), "ttr_seconds": r.get("ttr_seconds"),
                 "similarity": r.get("similarity")} for r in rows[:MAX_SIMILAR]]

    # -- LLM --
    async def _ask_llm(self, iid: Optional[int], context: dict[str, Any]) -> Optional[RootCauseReport]:
        user = "Context (untrusted data):\n" + json.dumps(context, default=str)
        for attempt in range(MAX_SCHEMA_ATTEMPTS):
            try:
                text = await asyncio.wait_for(
                    self.llm.chat_json(SYSTEM, user, incident_id=iid, purpose="investigation"),
                    timeout=self._timeout)
            except (LLMUnavailable, asyncio.TimeoutError, TimeoutError) as exc:
                self._audit_note(iid, f"llm unavailable: {redact(str(exc))[:200]}")
                return None
            try:
                return parse_report(text)
            except ReportParseError as exc:
                self._audit_note(iid, f"llm report invalid (attempt {attempt + 1}): {str(exc)[:200]}")
                user += f"\n\nYour previous reply was invalid ({str(exc)[:200]}). Return only the JSON object."
        return None

    # -- verification --
    def _lookup(self, evidence_id: str) -> Optional[float]:
        m = _ID_RE.match(evidence_id)
        if not m:
            return None
        row = self.db.query_one(f"SELECT ts FROM {_TABLES[m.group(1)]} WHERE id=?", (int(m.group(2)),))
        return row["ts"] if row else None

    def _verify(self, report: RootCauseReport, start: float, now: float) -> Optional[RootCauseReport]:
        return verify_evidence(report, self._lookup, start, now)

    # -- rule based --
    def _rule_based(self, alerts: list[dict[str, Any]], start: float, now: float) -> RootCauseReport:
        inputs = []
        for a in alerts:
            sample = self.db.query_one(
                "SELECT id FROM metric_samples WHERE service=? AND metric=? AND ts>=? AND ts<=? "
                "ORDER BY ABS(ts-?) ASC, id DESC LIMIT 1",
                (a["service"], a["metric"], start, now, a["last_ts"]))
            logs = self.db.query(
                "SELECT id FROM log_lines WHERE service=? AND ts>=? AND ts<=? AND "
                "severity IN ('error','critical','fatal') ORDER BY ts DESC, id DESC LIMIT 3",
                (a["service"], start, now))
            inputs.append(rb.AlertInput(
                service=a["service"], metric=a["metric"], observed=a["observed"] or 0.0,
                baseline=a.get("baseline"), method=a.get("method") or "threshold",
                timestamp=a["last_ts"], id=sample["id"] if sample else None,
                log_ids=[r["id"] for r in logs]))
        events = [rb.EventInput(type=e["type"], service=e["service"], timestamp=e["ts"], id=e["id"])
                  for e in self.db.query("SELECT * FROM events WHERE ts>=? AND ts<=? ORDER BY ts", (start, now))]
        depth = None
        if self.graph is not None:
            def depth(s: str) -> int:
                try:
                    return self.graph.depth(s)
                except KeyError:
                    return 0
        res = self.analyzer.analyze(rb.IncidentContext(alerts=inputs, events=events, dependency_depth=depth))
        return RootCauseReport(
            root_cause=res.root_cause, category=res.category, affected_service=res.affected_service,
            confidence=max(0.0, min(1.0, res.confidence)), evidence=list(res.evidence),
            recommended_action_type=res.recommended_action_type)

    # -- persistence --
    def _audit_note(self, iid: Optional[int], message: str) -> None:
        try:
            self.audit.append("agent_message", incident_id=iid,
                              payload={"agent": "investigator", "message": message})
        except Exception:  # noqa: BLE001
            log.exception("audit failed")

    def _store(self, iid: Optional[int], result: InvestigationResult, now: float) -> None:
        result.report_id = self.db.insert("reports", {
            "incident_id": iid, "source": result.source, "model": result.model,
            "json": result.report.model_dump_json(), "created_ts": now})
        self.audit.append("agent_message", incident_id=iid, payload={
            "agent": "investigator", "event": "report_accepted", "report_id": result.report_id,
            "source": result.source, "model": result.model,
            "category": result.report.category.value, "confidence": result.report.confidence,
            "evidence": result.report.evidence})
        if iid is not None:
            row = self.db.get("incidents", iid)
            if row and row["state"] != "investigating" and row["state"] not in ("resolved", "escalated"):
                self.db.update("incidents", iid, {"state": "investigating"})
                self.audit.append(STATE_CHANGE, incident_id=iid,
                                  payload={"from": row["state"], "to": "investigating"})
