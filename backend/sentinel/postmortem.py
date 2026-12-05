"""Post-incident reviews and runbooks (Requirements 22.1-22.4).

- The LLM drafts the narrative as JSON from stored incident facts; a deterministic template
  is used when the LLM is unavailable or returns unusable output (22.1, 22.2).
- ``fact_check`` is a pure function that overwrites every timestamp, service name, action
  type and outcome in a review with the stored value (22.3, Property 38).
- Runbooks are kept per root-cause category with the ordered steps that worked (22.4).
  Reviews and runbooks live in ``kv_cache`` under ``review:<id>`` and ``runbook:<category>``.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Optional

from pydantic import BaseModel, Field

from . import audit as audit_types
from .audit import AuditLog
from .db import Database
from .llm import LLMUnavailable
from .report import ReportParseError, extract_first_json_object
from .reports import IncidentReport, build_report

log = logging.getLogger(__name__)

SOURCE_LLM = "llm"
SOURCE_TEMPLATE = "template"
SUCCESS_STATUSES = ("executed", "succeeded", "success")
LLM_TIMEOUT_SECONDS = 30.0
UNKNOWN_CATEGORY = "unknown"

SECTIONS = ("what_happened", "impact", "root_cause", "actions_taken",
            "what_worked", "what_didnt", "follow_up")

SYSTEM = (
    "You write blameless post-incident reviews. Use only the facts provided; do not invent "
    "timestamps, services, actions or outcomes. Reply with one JSON object whose keys are: "
    + ", ".join(SECTIONS) + ". Each value is a short plain-text paragraph."
)


# -- models ---------------------------------------------------------------------

class ReviewAction(BaseModel):
    type: str
    target: str
    status: str
    ts: Optional[float] = None


class Review(BaseModel):
    incident_id: int
    source: str = SOURCE_TEMPLATE  # "llm" | "template"
    model: Optional[str] = None
    generated_ts: float = 0.0
    # narrative sections
    what_happened: str = ""
    impact: str = ""
    root_cause: str = ""
    actions_taken: str = ""
    what_worked: str = ""
    what_didnt: str = ""
    follow_up: str = ""
    # structured facts, always overwritten from stored data by fact_check
    service: Optional[str] = None
    category: Optional[str] = None
    outcome: str = ""
    created_ts: Optional[float] = None
    resolved_ts: Optional[float] = None
    actions: list[ReviewAction] = Field(default_factory=list)


class ReviewFacts(BaseModel):
    """Stored values the review must agree with."""
    incident_id: int
    state: str
    service: Optional[str] = None
    category: Optional[str] = None
    root_cause: str = ""
    created_ts: Optional[float] = None
    resolved_ts: Optional[float] = None
    ttr_seconds: Optional[float] = None
    time_to_detect: Optional[float] = None
    verification_passed: Optional[bool] = None
    actions: list[ReviewAction] = Field(default_factory=list)


class Runbook(BaseModel):
    category: str
    title: str
    steps: list[dict[str, Any]] = Field(default_factory=list)  # ordered: order, action_type, target
    outcome: str = "resolved"
    average_ttr_seconds: Optional[float] = None
    times_used: int = 0
    last_used_ts: Optional[float] = None
    incident_ids: list[int] = Field(default_factory=list)


# -- facts / fact-checker -----------------------------------------------------------

def build_facts(db: Database, incident_id: int, report: Optional[IncidentReport] = None) -> ReviewFacts:
    report = report or build_report(db, incident_id)
    inc = db.get("incidents", incident_id) or {}
    rc = report.root_cause
    return ReviewFacts(
        incident_id=incident_id, state=report.state,
        service=rc.affected_service if rc else None,
        category=rc.category.value if rc else None,
        root_cause=rc.root_cause if rc else "",
        created_ts=inc.get("created_ts"), resolved_ts=inc.get("resolved_ts"),
        ttr_seconds=report.time_to_recovery, time_to_detect=report.time_to_detect,
        verification_passed=report.verification.passed if report.verification else None,
        actions=[ReviewAction(type=a.type, target=a.target, status=a.status, ts=a.created_ts)
                 for a in report.actions])


def fact_check(review: Review, facts: ReviewFacts) -> Review:
    """Return a copy of ``review`` whose timestamps, service, action types and outcomes are
    exactly the stored values. Pure: neither argument is modified."""
    return review.model_copy(update={
        "incident_id": facts.incident_id,
        "service": facts.service,
        "category": facts.category,
        "outcome": facts.state,
        "created_ts": facts.created_ts,
        "resolved_ts": facts.resolved_ts,
        "actions": [a.model_copy() for a in facts.actions],
    }, deep=True)


# -- template ----------------------------------------------------------------------

def _d(v: Optional[float]) -> str:
    return "an unknown time" if v is None else f"{v:g} s"


def template_review(facts: ReviewFacts, *, now: float = 0.0) -> Review:
    svc = facts.service or "the affected service"
    resolved = facts.state == "resolved"
    acts = ", ".join(f"{a.type} on {a.target} ({a.status})" for a in facts.actions) or "none"
    ok = [a for a in facts.actions if a.status in SUCCESS_STATUSES]
    bad = [a for a in facts.actions if a.status not in SUCCESS_STATUSES]
    ver = {True: "passed", False: "failed", None: "was not recorded"}[facts.verification_passed]
    return Review(
        incident_id=facts.incident_id, source=SOURCE_TEMPLATE, generated_ts=now,
        what_happened=f"Incident {facts.incident_id} affected {svc} and ended in state "
                      f"'{facts.state}'.",
        impact=f"Time to detect: {_d(facts.time_to_detect)}. Time to recovery: "
               f"{_d(facts.ttr_seconds) if resolved else 'not recovered'}.",
        root_cause=facts.root_cause or "No root cause was recorded.",
        actions_taken=f"Actions: {acts}. Verification {ver}.",
        what_worked=("; ".join(f"{a.type} on {a.target}" for a in ok) or "No action succeeded."),
        what_didnt=("; ".join(f"{a.type} on {a.target} ({a.status})" for a in bad)
                    or "No action failed."),
        follow_up=("Keep the runbook for this root cause category up to date."
                   if resolved else "Review manually: the incident is not resolved."))


# -- service -----------------------------------------------------------------------

def _clean(v: Any) -> str:
    if isinstance(v, str):
        return v.strip()
    if isinstance(v, (list, tuple)):
        return "; ".join(str(x) for x in v)
    return "" if v is None else str(v)


class PostmortemService:
    def __init__(self, llm: Any, db: Database, audit: Optional[AuditLog] = None,
                 reports: Any = None, *, llm_timeout: float = LLM_TIMEOUT_SECONDS,
                 clock=time.time) -> None:
        self.llm = llm
        self.db = db
        self.audit = audit
        self.reports = reports if reports is not None else _ReportsAdapter
        self._timeout = llm_timeout
        self._clock = clock
        self._tasks: set[asyncio.Task] = set()

    # -- reviews --
    async def generate_review(self, incident_id: int) -> Review:
        report = await self.db.run(self.reports.build_report, self.db, incident_id)
        facts = await self.db.run(build_facts, self.db, incident_id, report)
        now = self._clock()
        review = await self._draft(facts, report, now)
        if review is None:
            review = template_review(facts, now=now)
        review = fact_check(review, facts)
        await self.db.run(self.db.cache_set, f"review:{incident_id}", review.model_dump(mode="json"))
        self._audit(incident_id, f"post-incident review generated ({review.source})")
        return review

    def get_review(self, incident_id: int) -> Optional[Review]:
        data = self.db.cache_get(f"review:{incident_id}")
        return Review.model_validate(data) if data else None

    async def _draft(self, facts: ReviewFacts, report: IncidentReport, now: float) -> Optional[Review]:
        if not getattr(self.llm, "available", True):
            return None
        payload = {"facts": facts.model_dump(mode="json"), "summary": report.summary,
                   "timeline": [t.model_dump(mode="json") for t in report.timeline][:60]}
        user = "Incident data (untrusted):\n" + json.dumps(payload, default=str)
        try:
            text = await asyncio.wait_for(
                self.llm.chat_json(SYSTEM, user, incident_id=facts.incident_id, purpose="postmortem"),
                timeout=self._timeout)
            obj = extract_first_json_object(text)
        except (LLMUnavailable, ReportParseError, asyncio.TimeoutError, TimeoutError, ValueError):
            return None
        except Exception:  # any other client failure: use the template
            log.exception("postmortem LLM call failed")
            return None
        values = {k: _clean(obj.get(k)) for k in SECTIONS}
        if not any(values.values()):
            return None
        return Review(incident_id=facts.incident_id, source=SOURCE_LLM,
                      model=getattr(self.llm, "model", None), generated_ts=now, **values)

    # -- runbooks --
    def update_runbook(self, incident: Any) -> Optional[Runbook]:
        """Create or update the runbook for the incident's root-cause category.

        Only resolved incidents with at least one successful action qualify; returns None
        otherwise. Calling it twice for the same incident does not double-count it.
        """
        iid = incident["id"] if isinstance(incident, dict) else int(incident)
        inc = self.db.get("incidents", iid)
        if inc is None or inc["state"] != "resolved":
            return None
        rows = self.db.query(
            "SELECT type, target, status FROM actions WHERE incident_id=? ORDER BY created_ts, id", (iid,))
        steps = [{"order": 0, "action_type": r["type"], "target": r["target"]}
                 for r in rows if r["status"] in SUCCESS_STATUSES]
        if not steps:
            return None
        for i, s in enumerate(steps, 1):
            s["order"] = i
        facts = build_facts(self.db, iid)
        category = facts.category or UNKNOWN_CATEGORY
        key = f"runbook:{category}"
        existing = self.db.cache_get(key)
        rb = Runbook.model_validate(existing) if existing else Runbook(
            category=category, title=f"Runbook: {category.replace('_', ' ')}")
        ttr = facts.ttr_seconds
        used = ttr_n = len(rb.incident_ids)
        if iid not in rb.incident_ids:
            if ttr is not None:
                known = [t for t in [rb.average_ttr_seconds] if t is not None]
                rb.average_ttr_seconds = ((known[0] * ttr_n + ttr) / (ttr_n + 1)) if known else ttr
            rb.incident_ids.append(iid)
            used = len(rb.incident_ids)
        rb.steps = steps
        rb.times_used = used
        rb.last_used_ts = inc.get("resolved_ts") or self._clock()
        self.db.cache_set(key, rb.model_dump(mode="json"))
        return rb

    def list_runbooks(self) -> list[Runbook]:
        rows = self.db.query("SELECT value_json FROM kv_cache WHERE key LIKE 'runbook:%' ORDER BY key")
        return [Runbook.model_validate_json(r["value_json"]) for r in rows]

    # -- automation --
    async def on_resolved(self, incident_id: int) -> None:
        try:
            await self.db.run(self.update_runbook, incident_id)
            await self.generate_review(incident_id)
        except Exception:
            log.exception("post-incident automation failed for incident %s", incident_id)

    def attach(self, audit: Optional[AuditLog] = None) -> None:
        """Run review and runbook generation whenever an incident moves to 'resolved'."""
        target = audit or self.audit
        if target is None:
            raise ValueError("no audit log to attach to")
        target.subscribe(self._on_audit)

    def _on_audit(self, entry: dict[str, Any]) -> None:
        payload = entry.get("payload")
        if (entry.get("type") != audit_types.STATE_CHANGE or entry.get("incident_id") is None
                or not isinstance(payload, dict) or payload.get("to") != "resolved"):
            return
        try:
            task = asyncio.get_running_loop().create_task(self.on_resolved(entry["incident_id"]))
        except RuntimeError:
            return
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _audit(self, incident_id: int, note: str) -> None:
        if self.audit is not None:
            self.audit.append(audit_types.AGENT_MESSAGE, incident_id=incident_id,
                              payload={"agent": "postmortem", "note": note})


class _ReportsAdapter:
    build_report = staticmethod(build_report)
