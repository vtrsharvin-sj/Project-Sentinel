"""Incident timelines, recovery reports (Markdown/JSON) and the aggregate summary.

Requirements 19.1, 19.3-19.7.

Definitions
- time_to_detect: incident ``created_ts`` minus the earliest onset, where the onset is the
  earliest of the incident's alert ``first_ts`` values and its ``fault_injected`` audit
  entries. Never negative. ``None`` when no onset is known.
- time_to_recovery: ``resolved_ts - created_ts`` (``ttr_seconds`` when stored). Only for
  resolved incidents, otherwise ``None``.
- autonomous resolution rate: resolved incidents with no escalation audit entry and no
  approval request on any of their actions, divided by all terminal (resolved or
  escalated) incidents. 0.0 when there are none.
"""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, Field, ValidationError

from . import audit as audit_types
from .audit import AuditLog
from .db import Database
from .report import RootCauseReport

TERMINAL_STATES = ("resolved", "escalated")
IN_PROGRESS = "in_progress"


class TimelineEntry(BaseModel):
    ts: float
    kind: str
    title: str
    detail: str = ""


class ActionOutcome(BaseModel):
    id: Optional[int] = None
    type: str
    target: str
    reason: str = ""
    status: str
    attempt: int = 1
    created_ts: Optional[float] = None
    approval_status: Optional[str] = None
    approval_operator: Optional[str] = None


class VerificationOutcome(BaseModel):
    ts: float
    passed: Optional[bool] = None
    detail: str = ""


class IncidentReport(BaseModel):
    incident_id: int
    state: str
    status: str  # "in_progress" or the terminal state ("resolved" / "escalated")
    summary: str
    timeline: list[TimelineEntry] = Field(default_factory=list)
    root_cause: Optional[RootCauseReport] = None
    actions: list[ActionOutcome] = Field(default_factory=list)
    time_to_detect: Optional[float] = None
    time_to_recovery: Optional[float] = None
    verification: Optional[VerificationOutcome] = None


class RecoverySummary(BaseModel):
    total: int = 0
    counts_by_state: dict[str, int] = Field(default_factory=dict)
    mean_time_to_detect: Optional[float] = None
    mean_time_to_recovery: Optional[float] = None
    autonomous_resolution_rate: float = 0.0


class IncidentNotFound(LookupError):
    pass


# -- helpers ---------------------------------------------------------------

def _fmt(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, float):
        return f"{v:g}"
    return str(v)


def _payload_text(payload: Any) -> str:
    if payload is None:
        return ""
    if isinstance(payload, dict):
        # the LLM model id stays in the Audit_Log only; reports and timelines never print it
        return ", ".join(f"{k}={_fmt(v)}" for k, v in payload.items() if k != "model")
    return _fmt(payload)


def _verification_passed(payload: Any) -> Optional[bool]:
    if not isinstance(payload, dict):
        return None
    for key in ("passed", "success", "ok", "verified"):
        if isinstance(payload.get(key), bool):
            return payload[key]
    for key in ("result", "outcome", "status"):
        val = payload.get(key)
        if isinstance(val, str):
            low = val.lower()
            if low in ("pass", "passed", "success", "succeeded", "ok", "resolved"):
                return True
            if low in ("fail", "failed", "failure"):
                return False
    return None


def _load_root_cause(db: Database, incident_id: int) -> Optional[tuple[float, RootCauseReport]]:
    rows = db.query(
        "SELECT json, created_ts FROM reports WHERE incident_id=? ORDER BY created_ts DESC, id DESC",
        (incident_id,))
    for row in rows:
        try:
            return row["created_ts"], RootCauseReport.model_validate_json(row["json"])
        except (ValidationError, ValueError, TypeError):
            continue
    return None


class _Data:
    """All stored records for one incident."""

    def __init__(self, db: Database, incident_id: int) -> None:
        inc = db.get("incidents", incident_id)
        if inc is None:
            raise IncidentNotFound(f"incident {incident_id} not found")
        self.incident = inc
        self.audit = AuditLog(db).query(incident_id=incident_id, limit=1_000_000)
        self.alerts = db.query(
            "SELECT * FROM alerts WHERE incident_id=? ORDER BY first_ts, id", (incident_id,))
        self.actions = db.query(
            "SELECT * FROM actions WHERE incident_id=? ORDER BY created_ts, id", (incident_id,))
        self.approvals: dict[int, dict[str, Any]] = {}
        for a in self.actions:
            rows = db.query("SELECT * FROM approvals WHERE action_id=? ORDER BY id DESC", (a["id"],))
            if rows:
                self.approvals[a["id"]] = rows[0]
        self.all_approvals = [
            r for a in self.actions
            for r in db.query("SELECT * FROM approvals WHERE action_id=? ORDER BY id", (a["id"],))]
        self.root_cause = _load_root_cause(db, incident_id)


def _timeline(d: _Data) -> list[TimelineEntry]:
    out: list[TimelineEntry] = []
    inc = d.incident
    out.append(TimelineEntry(ts=inc["created_ts"], kind="incident",
                             title="Incident created", detail=f"state={inc['state']}"))
    for e in d.audit:
        kind = "verification" if e["type"] == audit_types.VERIFICATION else "audit"
        out.append(TimelineEntry(ts=e["ts"], kind=kind, title=e["type"],
                                 detail=_payload_text(e["payload"]) +
                                 (f" (operator={e['operator']})" if e.get("operator") else "")))
    for a in d.alerts:
        out.append(TimelineEntry(
            ts=a["first_ts"], kind="alert", title=f"Alert on {a['service']}: {a['metric']}",
            detail=f"observed={_fmt(a['observed'])}, baseline={_fmt(a['baseline'])}, "
                   f"method={_fmt(a['method'])}, state={a['state']}"))
    if d.root_cause is not None:
        ts, rc = d.root_cause
        out.append(TimelineEntry(
            ts=ts, kind="root_cause", title=f"Root cause: {rc.category.value}",
            detail=f"{rc.root_cause} (service={rc.affected_service}, confidence={rc.confidence:g})"))
    for a in d.actions:
        out.append(TimelineEntry(
            ts=a["created_ts"], kind="action", title=f"Action {a['type']} on {a['target']}",
            detail=f"status={a['status']}, attempt={a['attempt']}, reason={a['reason'] or ''}"))
    for ap in d.all_approvals:
        ts = ap["decided_ts"]
        if ts is None:
            act = next((x for x in d.actions if x["id"] == ap["action_id"]), None)
            ts = act["created_ts"] if act else d.incident["created_ts"]
        out.append(TimelineEntry(
            ts=ts, kind="approval", title=f"Approval {ap['status']} for action {ap['action_id']}",
            detail=f"operator={_fmt(ap['operator'])}, reason={_fmt(ap['reason'])}"))
    out.sort(key=lambda t: t.ts)  # list.sort is stable: ties keep source order
    return out


def _time_to_detect(d: _Data) -> Optional[float]:
    onsets = [a["first_ts"] for a in d.alerts]
    onsets += [e["ts"] for e in d.audit if e["type"] == audit_types.FAULT_INJECTED]
    if not onsets:
        return None
    return max(0.0, d.incident["created_ts"] - min(onsets))


def _time_to_recovery(inc: dict[str, Any]) -> Optional[float]:
    if inc["state"] != "resolved":
        return None
    if inc.get("ttr_seconds") is not None:
        return float(inc["ttr_seconds"])
    if inc.get("resolved_ts") is not None:
        return float(inc["resolved_ts"] - inc["created_ts"])
    return None


def _autonomous(d: _Data) -> bool:
    if d.incident["state"] != "resolved":
        return False
    if any(e["type"] == audit_types.ESCALATION for e in d.audit):
        return False
    return not d.all_approvals


# -- public API --------------------------------------------------------------

def build_timeline(db: Database, incident_id: int) -> list[TimelineEntry]:
    """Merged, timestamp-ordered (stable) timeline of everything known about an incident."""
    return _timeline(_Data(db, incident_id))


def build_report(db: Database, incident_id: int) -> IncidentReport:
    d = _Data(db, incident_id)
    inc = d.incident
    state = inc["state"]
    status = state if state in TERMINAL_STATES else IN_PROGRESS

    ver: Optional[VerificationOutcome] = None
    for e in d.audit:  # audit is ascending; keep the latest
        if e["type"] == audit_types.VERIFICATION:
            ver = VerificationOutcome(ts=e["ts"], passed=_verification_passed(e["payload"]),
                                      detail=_payload_text(e["payload"]))

    actions = []
    for a in d.actions:
        ap = d.approvals.get(a["id"])
        actions.append(ActionOutcome(
            id=a["id"], type=a["type"], target=a["target"], reason=a["reason"] or "",
            status=a["status"], attempt=a["attempt"], created_ts=a["created_ts"],
            approval_status=ap["status"] if ap else None,
            approval_operator=ap["operator"] if ap else None))

    rc = d.root_cause[1] if d.root_cause else None
    ttd, ttr = _time_to_detect(d), _time_to_recovery(inc)
    parts = [f"Incident {incident_id} is {status.replace('_', ' ')} (state: {state})."]
    if rc is not None:
        parts.append(f"Root cause: {rc.root_cause} (category {rc.category.value}, "
                     f"service {rc.affected_service}).")
    if actions:
        parts.append("Actions: " + "; ".join(f"{a.type} on {a.target} -> {a.status}" for a in actions) + ".")
    if ttd is not None:
        parts.append(f"Detected in {ttd:g}s.")
    if ttr is not None:
        parts.append(f"Recovered in {ttr:g}s.")

    return IncidentReport(
        incident_id=incident_id, state=state, status=status, summary=" ".join(parts),
        timeline=_timeline(d), root_cause=rc, actions=actions,
        time_to_detect=ttd, time_to_recovery=ttr, verification=ver)


def to_json(report: IncidentReport) -> str:
    return report.model_dump_json()


def from_json(text: str) -> IncidentReport:
    return IncidentReport.model_validate_json(text)


def _md(text: str) -> str:
    return str(text).replace("|", "\\|").replace("\n", " ")


def _dur(v: Optional[float]) -> str:
    return "n/a" if v is None else f"{v:.1f} s"


def render_markdown(report: IncidentReport) -> str:
    lines = [f"# Incident {report.incident_id} report", ""]
    if report.status == IN_PROGRESS:
        lines += ["> **IN PROGRESS**: this incident is not yet resolved or escalated.", ""]
    lines += [f"- **Status:** {report.status}", f"- **State:** {report.state}",
              f"- **Time to detect:** {_dur(report.time_to_detect)}",
              f"- **Time to recovery:** {_dur(report.time_to_recovery)}", "",
              "## Summary", "", report.summary, "", "## Root cause", ""]
    rc = report.root_cause
    if rc is None:
        lines.append("No root cause report available.")
    else:
        lines += [f"- **Root cause:** {rc.root_cause}", f"- **Category:** {rc.category.value}",
                  f"- **Affected service:** {rc.affected_service}",
                  f"- **Confidence:** {rc.confidence:g}",
                  f"- **Recommended action:** {rc.recommended_action_type.value}",
                  "- **Evidence:** " + (", ".join(f"`{e}`" for e in rc.evidence) or "none")]
    lines += ["", "## Actions", ""]
    if report.actions:
        lines += ["| Action | Target | Status | Attempt | Approval | Reason |", "|---|---|---|---|---|---|"]
        for a in report.actions:
            appr = a.approval_status or "n/a"
            if a.approval_operator:
                appr += f" ({a.approval_operator})"
            lines.append(f"| {_md(a.type)} | {_md(a.target)} | {_md(a.status)} | {a.attempt} "
                         f"| {_md(appr)} | {_md(a.reason)} |")
    else:
        lines.append("No actions taken.")
    lines += ["", "## Verification", ""]
    v = report.verification
    if v is None:
        lines.append("No verification result.")
    else:
        verdict = "passed" if v.passed else "failed" if v.passed is False else "unknown"
        lines.append(f"- **Result:** {verdict}")
        lines.append(f"- **Detail:** {v.detail}")
    lines += ["", "## Timeline", ""]
    if report.timeline:
        lines += ["| Time (epoch s) | Kind | Event | Detail |", "|---|---|---|---|"]
        for t in report.timeline:
            lines.append(f"| {t.ts:.3f} | {_md(t.kind)} | {_md(t.title)} | {_md(t.detail)} |")
    else:
        lines.append("No events.")
    return "\n".join(lines) + "\n"


def summary(db: Database) -> RecoverySummary:
    """Aggregate over all incidents."""
    rows = db.query("SELECT id FROM incidents ORDER BY id")
    counts: dict[str, int] = {}
    ttds: list[float] = []
    ttrs: list[float] = []
    autonomous = terminal = 0
    for r in rows:
        d = _Data(db, r["id"])
        state = d.incident["state"]
        counts[state] = counts.get(state, 0) + 1
        ttd = _time_to_detect(d)
        if ttd is not None:
            ttds.append(ttd)
        ttr = _time_to_recovery(d.incident)
        if ttr is not None:
            ttrs.append(ttr)
        if state in TERMINAL_STATES:
            terminal += 1
            autonomous += 1 if _autonomous(d) else 0
    return RecoverySummary(
        total=len(rows), counts_by_state=counts,
        mean_time_to_detect=sum(ttds) / len(ttds) if ttds else None,
        mean_time_to_recovery=sum(ttrs) / len(ttrs) if ttrs else None,
        autonomous_resolution_rate=autonomous / terminal if terminal else 0.0)
