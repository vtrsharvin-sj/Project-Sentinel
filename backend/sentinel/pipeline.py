"""Incident pipeline: the incident state machine and the orchestration of every component.

``process_incident`` drives one incident through

    open -> investigating -> (awaiting_approval) -> remediating -> verifying -> resolved
                                     \\__________________________________\\__ escalated

The legal transitions live in the pure table ``TRANSITIONS`` and are checked by
``validate_transition`` before every state write. Every state change writes a ``state_change``
Audit_Log entry and publishes an event (``{"type": "incident", ...}``) to the callbacks registered
with ``IncidentPipeline.subscribe`` (the WebSocket layer). Approval and alert changes are published
as ``approval`` and ``alert`` events.

Decisions (Requirements 4.10, 5.6-5.13, 6.3-6.7, 10.1, 10.2):

* restart and scale proceed automatically, rollback and isolate create an Approval_Request
  (with the impact preview) and wait for the Operator;
* rejected, cancelled or expired approvals escalate the incident and record the reason;
* a rate-limit or cool-down deferral keeps the incident in ``investigating`` and re-checks the
  action after ``retry_after`` seconds;
* in dry-run mode the intent is audited, no container changes and the incident stays in
  ``investigating`` for the Operator;
* a failed verification asks the Planner for an alternative action (never repeating an attempted
  one) until ``settings.retry_limit`` attempts were made, then the incident escalates.

``run_forever`` consumes Detector alert events, attaches them to incidents with the Correlator and
starts exactly one worker task per new incident. ``start`` / ``stop`` also run the periodic hooks
(autoscaler, SLO engine, predictor, log analyzer, retention).
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping, Optional

from . import audit as audit_events
from .agents import (InvestigatorAgent, MessageBus, MonitorAgent, RemediationAgent,
                     VerificationAgent)
from .approvals import APPROVED, REJECTED
from .detector import AlertEvent
from .impact import impact_preview
from .models import Alert, RecoveryAction
from .notifier import (APPROVAL_NEEDED, INCIDENT_CREATED, INCIDENT_ESCALATED, INCIDENT_RESOLVED)
from .safeguards import DEFER, DRY_RUN, NEEDS_APPROVAL, REFUSE, SENSITIVE_ACTIONS

log = logging.getLogger(__name__)

# -- states and transitions ---------------------------------------------------------

OPEN = "open"
INVESTIGATING = "investigating"
AWAITING_APPROVAL = "awaiting_approval"
REMEDIATING = "remediating"
VERIFYING = "verifying"
RESOLVED = "resolved"
ESCALATED = "escalated"

STATES = (OPEN, INVESTIGATING, AWAITING_APPROVAL, REMEDIATING, VERIFYING, RESOLVED, ESCALATED)
TERMINAL_STATES = frozenset({RESOLVED, ESCALATED})

TRANSITIONS: dict[str, frozenset[str]] = {
    OPEN: frozenset({INVESTIGATING}),
    INVESTIGATING: frozenset({AWAITING_APPROVAL, REMEDIATING, ESCALATED}),
    AWAITING_APPROVAL: frozenset({REMEDIATING, ESCALATED}),
    REMEDIATING: frozenset({VERIFYING, ESCALATED}),
    VERIFYING: frozenset({RESOLVED, INVESTIGATING, ESCALATED}),
    RESOLVED: frozenset(),
    ESCALATED: frozenset(),
}

# outcomes of process_incident
OUTCOME_RESOLVED = "resolved"
OUTCOME_ESCALATED = "escalated"
OUTCOME_DRY_RUN = "dry_run"
OUTCOME_SKIPPED = "skipped"

EVENT_INCIDENT = "incident"
EVENT_APPROVAL = "approval"
EVENT_ALERT = "alert"

DEFAULT_INTERVALS = {"autoscaler": 10.0, "slo": 15.0, "predictor": 10.0,
                     "log_analyzer": 10.0, "retention": 3600.0}

_STOP = object()


class InvalidTransition(ValueError):
    """The requested incident state change is not in the transition table."""


def is_valid_transition(from_state: str, to_state: str) -> bool:
    return to_state in TRANSITIONS.get(from_state, frozenset())


def validate_transition(from_state: str, to_state: str) -> None:
    """Raise InvalidTransition unless ``from_state -> to_state`` is allowed."""
    if from_state not in TRANSITIONS:
        raise InvalidTransition(f"unknown incident state '{from_state}'")
    if to_state not in TRANSITIONS:
        raise InvalidTransition(f"unknown incident state '{to_state}'")
    if to_state not in TRANSITIONS[from_state]:
        raise InvalidTransition(f"transition {from_state} -> {to_state} is not allowed")


@dataclass
class PipelineOutcome:
    incident_id: int
    outcome: str                 # resolved | escalated | dry_run | skipped
    state: str                   # incident state after processing
    reason: str = ""
    actions: list[RecoveryAction] = field(default_factory=list)


@dataclass
class _Run:
    """Per-incident working data of a running process_incident."""
    diagnosis: Any = None
    attempted: list[RecoveryAction] = field(default_factory=list)


EventCallback = Callable[[dict[str, Any]], Any]


class IncidentPipeline:
    def __init__(
        self, *, db: Any, audit: Any, settings: Any, graph: Any, planner: Any, executor: Any,
        safeguards: Any, approvals: Any, verifier: Any, knowledge: Any,
        investigator: Any = None, correlator: Any = None, notifier: Any = None,
        postmortem: Any = None, detector: Any = None, collector: Any = None,
        predictor: Any = None, autoscaler: Any = None, slo: Any = None, log_analyzer: Any = None,
        bus: Optional[MessageBus] = None, labels_lookup: Optional[Callable[[str], Any]] = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        approval_sweep_interval: float = 5.0, approval_poll_interval: float = 1.0,
        max_deferrals: int = 20, settle_seconds: float = 7.0,
        intervals: Optional[Mapping[str, float]] = None,
    ) -> None:
        self.db = db
        self.audit = audit
        self.settings = settings
        self.graph = graph
        self.planner = planner
        self.executor = executor
        self.safeguards = safeguards
        self.approvals = approvals
        self.verifier = verifier
        self.knowledge = knowledge
        self.correlator = correlator
        self.notifier = notifier
        self.postmortem = postmortem
        self.detector = detector
        self.collector = collector
        self.predictor = predictor
        self.autoscaler = autoscaler
        self.slo = slo
        self.log_analyzer = log_analyzer
        self._clock = clock
        self._sleep = sleep
        self.approval_sweep_interval = approval_sweep_interval
        self.approval_poll_interval = approval_poll_interval
        self.max_deferrals = max_deferrals
        self.settle_seconds = settle_seconds
        self.intervals = {**DEFAULT_INTERVALS, **(intervals or {})}
        self._labels_lookup = labels_lookup or getattr(executor, "labels_lookup", None) \
            or (lambda name: None)

        self.bus = bus or MessageBus(audit)
        self.monitor = MonitorAgent(self.bus)
        self.remediation = RemediationAgent(self.bus, planner, executor)
        self.verification = VerificationAgent(self.bus, verifier)
        self.investigator_agent = None
        if investigator is not None:
            self.investigator_agent = investigator if isinstance(investigator, InvestigatorAgent) \
                else InvestigatorAgent(self.bus, audit, investigator, graph)

        self.subscribers: list[EventCallback] = []
        self._runs: dict[int, _Run] = {}
        self._published: dict[int, str] = {}
        self._scheduled: set[int] = set()
        self._workers: dict[int, asyncio.Task] = {}
        self._queue: asyncio.Queue = asyncio.Queue()
        self._main_task: Optional[asyncio.Task] = None
        self._loop_tasks: list[asyncio.Task] = []
        self._running = False
        self._subscribed = False

    # ================================================================== event bus
    def subscribe(self, callback: EventCallback) -> None:
        self.subscribers.append(callback)

    def unsubscribe(self, callback: EventCallback) -> None:
        if callback in self.subscribers:
            self.subscribers.remove(callback)

    def _emit(self, kind: str, data: dict[str, Any]) -> dict[str, Any]:
        event = {"type": kind, "ts": self._clock(), "data": data}
        for cb in list(self.subscribers):
            try:
                result = cb(event)
                if inspect.isawaitable(result):
                    try:
                        task = asyncio.get_running_loop().create_task(result)
                    except RuntimeError:
                        result.close() if hasattr(result, "close") else None
                        continue
                    task.add_done_callback(_log_task_error)
            except Exception:  # noqa: BLE001 - a broken subscriber must not stop the pipeline
                log.exception("pipeline event subscriber failed")
        return event

    # ================================================================== helpers
    def _row(self, iid: int) -> Optional[dict[str, Any]]:
        return self.db.get("incidents", iid)

    def _state(self, iid: int) -> Optional[str]:
        row = self._row(iid)
        return row["state"] if row else None

    def _services_in_open_incidents(self) -> set[str]:
        """Services alerting in, or named as root candidate of, an incident that is not finished."""
        try:
            rows = self.db.query(
                "SELECT DISTINCT a.service AS s FROM alerts a JOIN incidents i ON a.incident_id = i.id "
                "WHERE i.state NOT IN ('resolved','escalated') "
                "UNION SELECT root_candidate AS s FROM incidents "
                "WHERE state NOT IN ('resolved','escalated') AND root_candidate IS NOT NULL")
        except Exception:  # noqa: BLE001
            log.exception("open incident lookup failed")
            return set()
        return {r["s"] for r in rows if r["s"]}

    def _alert_rows(self, iid: int) -> list[dict[str, Any]]:
        return self.db.query("SELECT * FROM alerts WHERE incident_id=? ORDER BY id", (iid,))

    def _incident_dict(self, iid: int, **extra: Any) -> dict[str, Any]:
        row = self._row(iid) or {}
        services = sorted({a["service"] for a in self._alert_rows(iid)})
        return {"id": iid, "services": services, "state": row.get("state"),
                "severity": row.get("severity"), "root_candidate": row.get("root_candidate"), **extra}

    async def _notify(self, event: str, iid: int, **extra: Any) -> None:
        if self.notifier is None:
            return
        try:
            await self.notifier.notify(event, self._incident_dict(iid, **extra))
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("notification %s failed", event)

    def _set_action_status(self, action_id: Optional[int], status: str) -> None:
        if action_id is not None:
            self.db.update("actions", action_id, {"status": status})

    def _load_attempted(self, iid: int) -> list[RecoveryAction]:
        rows = self.db.query(
            "SELECT * FROM actions WHERE incident_id=? AND status IN ('executed','failed') "
            "ORDER BY id", (iid,))
        out = []
        for r in rows:
            out.append(RecoveryAction(
                id=r["id"], incident_id=iid, type=r["type"], target=r["target"],
                reason=r["reason"] or "", status=r["status"], attempt=r["attempt"],
                params=json.loads(r["params_json"]) if r.get("params_json") else {},
                created_ts=r["created_ts"]))
        return out

    def _persist_action(self, iid: Optional[int], action: RecoveryAction) -> None:
        action.incident_id = iid
        action.id = self.db.insert("actions", {
            "incident_id": iid, "type": action.type, "target": action.target,
            "reason": action.reason, "status": "planned", "attempt": action.attempt,
            "params_json": json.dumps(action.params), "created_ts": self._clock()})

    def _impact(self, action: RecoveryAction) -> Optional[dict[str, Any]]:
        try:
            return impact_preview(action.type, action.target, self.graph)
        except Exception:  # noqa: BLE001 - unknown target: no preview
            log.warning("no impact preview for %s on %s", action.type, action.target)
            return None

    # ================================================================== state changes
    async def _transition(self, iid: int, to: str, reason: str = "",
                          values: Optional[dict[str, Any]] = None) -> bool:
        """Validate and apply a state change; audit it and publish the event.

        Returns False when the incident is already in ``to`` (only the missing event is published,
        for example after the Investigator changed the state itself).
        """
        row = self._row(iid)
        if row is None:
            raise LookupError(f"incident {iid} not found")
        cur = row["state"]
        if cur == to:
            if self._published.get(iid) != to:
                self._publish_state(iid, None, to, reason)
            return False
        validate_transition(cur, to)
        self.db.update("incidents", iid, {"state": to, **(values or {})})
        payload = {"from": cur, "to": to}
        if reason:
            payload["reason"] = reason
        self.audit.append(audit_events.STATE_CHANGE, incident_id=iid, payload=payload)
        self._publish_state(iid, cur, to, reason)
        return True

    def _publish_state(self, iid: int, frm: Optional[str], to: str, reason: str) -> None:
        self._published[iid] = to
        row = self._row(iid) or {}
        self._emit(EVENT_INCIDENT, {
            "id": iid, "from": frm, "state": to, "reason": reason,
            "severity": row.get("severity"), "root_candidate": row.get("root_candidate"),
            "type": row.get("type"), "resolved_ts": row.get("resolved_ts"),
            "ttr_seconds": row.get("ttr_seconds")})

    # ================================================================== process_incident
    async def process_incident(self, incident_id: int) -> PipelineOutcome:
        row = self._row(incident_id)
        if row is None:
            return PipelineOutcome(incident_id, OUTCOME_SKIPPED, "missing", "incident not found")
        if row["state"] in TERMINAL_STATES:
            return PipelineOutcome(incident_id, OUTCOME_SKIPPED, row["state"], "already finished")
        run = self._runs[incident_id] = _Run(attempted=self._load_attempted(incident_id))
        try:
            return await self._process(incident_id, row, run)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.exception("pipeline failed for incident %s", incident_id)
            return await self._escalate(incident_id, f"internal error: {type(exc).__name__}: {exc}")
        finally:
            self._runs.pop(incident_id, None)

    async def _process(self, iid: int, row: dict[str, Any], run: _Run) -> PipelineOutcome:
        if self.investigator_agent is None:
            raise RuntimeError("no investigator configured")
        if row.get("type") == "predicted":
            self.audit.append(audit_events.AGENT_MESSAGE, incident_id=iid, payload={
                "agent": "pipeline", "event": "predicted_incident",
                "note": "preventive handling of a predicted incident"})
        retry_limit = int(self.settings.retry_limit)

        while True:
            if run.diagnosis is None:
                run.diagnosis = await self._investigate(iid)
                await self._transition(iid, INVESTIGATING, "report accepted")

            proposal, action = await self.remediation.propose(iid, run.diagnosis, run.attempted)
            if action is None:
                return await self._escalate(iid, "no untried recovery action remains")

            result, outcome = await self._carry_out(iid, action, run)
            if outcome is not None:
                return outcome

            # -- verification --
            await self._transition(iid, VERIFYING, f"{action.type} on {action.target} completed")
            alerts = self._alert_rows(iid)
            try:
                vr = await self.verification.verify({"id": iid, "alerts": alerts}, iid, action.target)
                passed, detail = bool(getattr(vr, "resolved", False)), str(getattr(vr, "detail", ""))
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.exception("verifier failed for incident %s", iid)
                passed, detail = False, f"verifier error: {type(exc).__name__}: {exc}"
            if passed:
                return await self._resolve(iid, row, run)
            if len(run.attempted) >= retry_limit:
                return await self._escalate(
                    iid, f"retry limit of {retry_limit} reached without successful "
                         f"verification ({detail})")
            await self._transition(iid, INVESTIGATING, f"verification failed: {detail}")

    # -- investigation --
    async def _investigate(self, iid: int) -> Any:
        alerts = self._alert_rows(iid)
        obs = await self.monitor.observe(iid, alerts)
        outcome = await self.investigator_agent.investigate(obs)
        chosen = outcome.chosen
        if outcome.multi_service:
            # per-service diagnoses are stored without an incident id; store the merged winner
            self._store_report(iid, chosen)
        return chosen

    def _store_report(self, iid: int, diagnosis: Any) -> None:
        report_id = self.db.insert("reports", {
            "incident_id": iid, "source": diagnosis.source, "model": diagnosis.model,
            "json": diagnosis.report.model_dump_json(), "created_ts": self._clock()})
        self.audit.append(audit_events.AGENT_MESSAGE, incident_id=iid, payload={
            "agent": "investigator", "event": "report_accepted", "report_id": report_id,
            "source": diagnosis.source, "model": diagnosis.model,
            "category": diagnosis.report.category.value, "confidence": diagnosis.report.confidence,
            "evidence": diagnosis.report.evidence})

    # -- decision and execution --
    async def _guard(self, action: RecoveryAction) -> Any:
        return await asyncio.to_thread(self.safeguards.check, action, self._labels_lookup)

    async def _carry_out(self, iid: int, action: RecoveryAction, run: _Run
                         ) -> tuple[Any, Optional[PipelineOutcome]]:
        """Persist, gate and execute ``action``. Returns (result, None) when it was applied or
        (None, outcome) when the incident ended (escalated or dry-run)."""
        self._persist_action(iid, action)
        sensitive = action.type in SENSITIVE_ACTIONS
        if sensitive and self.safeguards.dry_run:
            # dry-run never asks an Operator: record the intent and leave the containers alone
            self.audit.append(audit_events.DRY_RUN_ACTION, incident_id=iid, payload={
                "type": action.type, "target": action.target, "reason": "dry-run mode: action "
                "recorded but not applied", "action_id": action.id})
            return None, self._dry_run_outcome(iid, action)

        approved = False
        deferrals = 0
        while True:
            decision = await self._guard(action)
            if decision.kind == REFUSE:
                self._set_action_status(action.id, "refused")
                return None, await self._escalate(iid, f"action refused: {decision.reason}")
            if decision.kind == NEEDS_APPROVAL:
                if approved:
                    return None, await self._escalate(
                        iid, "action still needs approval after it was approved")
                ended = await self._approval_gate(iid, action)
                if ended is not None:
                    return None, ended
                approved = True
                continue
            if decision.kind == DEFER:
                deferrals += 1
                if deferrals > self.max_deferrals:
                    return None, await self._escalate(
                        iid, f"action deferred {self.max_deferrals} times: {decision.reason}")
                self._set_action_status(action.id, "deferred")
                await self._sleep(max(float(decision.retry_after or 1.0), 0.0))
                continue
            if decision.kind == DRY_RUN:
                self._set_action_status(action.id, "dry_run")
                return None, self._dry_run_outcome(iid, action)
            break  # ALLOW

        await self._transition(iid, REMEDIATING, f"{action.type} on {action.target} allowed")
        deferrals = 0
        while True:
            self.db.update("actions", action.id, {"created_ts": self._clock()})
            result = await self.executor.apply(action)
            if result.status == "deferred":
                deferrals += 1
                if deferrals > self.max_deferrals:
                    return None, await self._escalate(iid, f"action deferred: {result.detail}")
                await self._sleep(max(float(result.retry_after or 1.0), 0.0))
                continue
            break

        if result.ok:
            action.status = "executed"
            run.attempted.append(action)
            return result, None
        if result.status == "dry_run":
            return None, self._dry_run_outcome(iid, action)
        if result.status == "failed":
            action.status = "failed"
            run.attempted.append(action)
            return None, await self._escalate(iid, f"action failed: {result.detail}")
        return None, await self._escalate(iid, f"executor {result.status}: {result.detail}")

    def _dry_run_outcome(self, iid: int, action: RecoveryAction) -> PipelineOutcome:
        self._set_action_status(action.id, "dry_run")
        return PipelineOutcome(iid, OUTCOME_DRY_RUN, self._state(iid) or "", "dry-run mode: "
                               f"{action.type} on {action.target} recorded, not applied", [action])

    # -- approval --
    async def _approval_gate(self, iid: int, action: RecoveryAction) -> Optional[PipelineOutcome]:
        preview = self._impact(action)
        approval = await self.db.run(self.approvals.create, action, iid, preview)
        self._set_action_status(action.id, "awaiting_approval")
        await self._transition(iid, AWAITING_APPROVAL,
                               f"{action.type} on {action.target} needs approval")
        self._emit(EVENT_APPROVAL, self._approval_data(approval, action, preview))
        await self._notify(APPROVAL_NEEDED, iid, approval_id=approval.id)

        status = await self._await_decision(approval.id)
        final = await self.db.run(self.approvals.get, approval.id) or approval
        self._emit(EVENT_APPROVAL, self._approval_data(final, action, preview))
        if status == APPROVED:
            self._set_action_status(action.id, "approved")
            return None
        self._set_action_status(action.id, "cancelled")
        if status == REJECTED:
            reason = f"approval rejected by {final.operator}: {final.reason}"
        elif status == "expired":
            reason = "approval expired without a decision"
        else:
            reason = f"approval {status}"
        return await self._escalate(iid, reason)

    @staticmethod
    def _approval_data(approval: Any, action: RecoveryAction, preview: Any) -> dict[str, Any]:
        return {"id": approval.id, "incident_id": approval.incident_id, "action_id": action.id,
                "status": approval.status, "operator": approval.operator,
                "reason": approval.reason, "expires_ts": approval.expires_ts,
                "action": {"type": action.type, "target": action.target, "reason": action.reason},
                "impact_preview": preview}

    async def _await_decision(self, approval_id: int) -> str:
        """Wait for the Operator; sweep overdue approvals so an expiry ends the wait."""
        while True:
            try:
                return await asyncio.wait_for(
                    self.approvals.wait_for_decision(
                        approval_id, poll_interval=self.approval_poll_interval),
                    timeout=self.approval_sweep_interval)
            except asyncio.TimeoutError:
                await self.db.run(self.approvals.expire_due)

    # -- end states --
    async def _resolve(self, iid: int, row: dict[str, Any], run: _Run) -> PipelineOutcome:
        now = self._clock()
        ttr = max(0.0, now - row["created_ts"])
        await self._transition(iid, RESOLVED, "verification passed", {
            "resolved_ts": now, "ttr_seconds": ttr, "rank": None})
        self._store_knowledge(iid, run, "resolved", ttr)
        self._recompute_ranks()
        await self._notify(INCIDENT_RESOLVED, iid)
        if self.postmortem is not None:
            try:
                await self.postmortem.on_resolved(iid)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("post-incident automation failed for %s", iid)
        return PipelineOutcome(iid, OUTCOME_RESOLVED, RESOLVED, "verification passed",
                               list(run.attempted))

    async def _escalate(self, iid: int, reason: str) -> PipelineOutcome:
        run = self._runs.get(iid) or _Run()
        cur = self._state(iid)
        if cur in TERMINAL_STATES:
            return PipelineOutcome(iid, OUTCOME_SKIPPED, cur or "", reason)
        if cur == OPEN:  # the table has no open -> escalated edge: pass through investigating
            await self._transition(iid, INVESTIGATING, "investigation did not complete")
        await self._transition(iid, ESCALATED, reason, {"rank": None})
        self.audit.append(audit_events.ESCALATION, incident_id=iid, payload={"reason": reason})
        self._store_knowledge(iid, run, "unresolved", None)
        self._recompute_ranks()
        await self._notify(INCIDENT_ESCALATED, iid, reason=reason)
        return PipelineOutcome(iid, OUTCOME_ESCALATED, ESCALATED, reason, list(run.attempted))

    def _store_knowledge(self, iid: int, run: _Run, outcome: str, ttr: Optional[float]) -> None:
        try:
            report = run.diagnosis.report if run.diagnosis is not None else None
            alerts = self._alert_rows(iid)
            row = self._row(iid) or {}
            last = run.attempted[-1] if run.attempted else None
            self.knowledge.store({
                "incident_id": iid,
                "service": report.affected_service if report else row.get("root_candidate"),
                "category": report.category.value if report else None,
                "signature": sorted({f"{a['service']}:{a['metric']}" for a in alerts}),
                "root_cause": report.root_cause if report else None,
                "action": last.type if last else None,
                "outcome": outcome, "ttr_seconds": ttr})
            self.audit.append(audit_events.RECORD_STORED, incident_id=iid, payload={
                "outcome": outcome, "knowledge": True,
                "report": self.db.query_one(
                    "SELECT id FROM reports WHERE incident_id=? ORDER BY id DESC LIMIT 1",
                    (iid,)) is not None})
        except Exception:  # noqa: BLE001
            log.exception("knowledge store failed for incident %s", iid)

    def _recompute_ranks(self) -> None:
        if self.correlator is None:
            return
        try:
            self.correlator.recompute_ranks()
        except Exception:  # noqa: BLE001
            log.exception("rank recompute failed")

    # ================================================================== alert intake
    def feed_alert_events(self, events: list[AlertEvent]) -> None:
        """Queue Detector events for ``run_forever`` (thread-agnostic on the loop thread)."""
        for ev in events:
            self._queue.put_nowait(ev)

    def update_graph_health(self, samples: list[Any]) -> None:
        """Set the Dependency_Graph health of each sampled service (Requirement 3.8).

        ``down``: the container is not up or its health check fails. ``degraded``: it is up but
        has an active detector/prediction alert. ``healthy`` otherwise. SLO burn-rate alerts
        (method ``burn_rate``, never attached to an incident) are a reliability signal over the
        last hour: they do not drive health, a service that is up and within its live thresholds
        stays ``healthy`` while its error budget is shown separately.
        """
        if self.graph is None or not samples:
            return
        latest: dict[str, dict[str, float]] = {}
        for s in samples:
            service = getattr(s, "service", None) or (s.get("service") if isinstance(s, dict) else None)
            metric = getattr(s, "metric", None) or (s.get("metric") if isinstance(s, dict) else None)
            value = getattr(s, "value", None) if hasattr(s, "value") else (s.get("value") if isinstance(s, dict) else None)
            if service in getattr(self.graph, "nodes", ()) and metric and value is not None:
                latest.setdefault(service, {})[metric] = float(value)
        if not latest:
            return
        try:
            alerting = {r["service"] for r in self.db.query(
                "SELECT DISTINCT service FROM alerts WHERE state='active' "
                "AND COALESCE(method,'') <> 'burn_rate'")}
        except Exception:  # noqa: BLE001
            alerting = set()
        for service, metrics in latest.items():
            if metrics.get("container_up") == 0.0 or metrics.get("health_ok") == 0.0:
                state = "down"
            elif "container_up" not in metrics and "health_ok" not in metrics:
                continue
            elif service in alerting:
                state = "degraded"
            else:
                state = "healthy"
            try:
                self.graph.set_health(service, state)
            except Exception:  # noqa: BLE001
                log.exception("setting health of %s failed", service)

    async def on_samples(self, samples: list[Any]) -> None:
        """Collector subscriber: update service health, run the Detector, queue its alert events."""
        if not samples:
            return
        self.update_graph_health(samples)
        if self.detector is None:
            return
        events = await asyncio.to_thread(self.detector.evaluate, samples)
        self.feed_alert_events(events)

    async def handle_alert_event(self, ev: AlertEvent) -> Optional[int]:
        """Attach an alert to an incident; schedule processing once for a new incident.

        Returns the incident id the alert belongs to (None for a cleared alert without one).
        """
        alert: Alert = ev.alert
        self._emit(EVENT_ALERT, {"kind": ev.kind, **alert.model_dump(mode="json")})
        if ev.kind == "cleared":
            if alert.id is not None and self.correlator is not None:
                try:
                    await asyncio.to_thread(self.correlator.clear_alert, alert.id)
                except Exception:  # noqa: BLE001
                    log.exception("clearing alert %s failed", alert.id)
            return alert.incident_id
        if alert.incident_id is not None:
            return alert.incident_id
        if self.correlator is None:
            return None
        incident = await asyncio.to_thread(self.correlator.attach, alert)
        iid = incident.id
        if iid is not None and iid not in self._scheduled and incident.state == OPEN:
            self._publish_state(iid, None, OPEN, "incident created")
            await self._notify(INCIDENT_CREATED, iid)
            self.schedule(iid)
        return iid

    # ================================================================== workers
    def schedule(self, incident_id: int) -> bool:
        """Start the single worker task of an incident. False when one was already started."""
        if incident_id in self._scheduled:
            return False
        self._scheduled.add(incident_id)
        task = asyncio.get_running_loop().create_task(
            self._run_worker(incident_id), name=f"incident-{incident_id}")
        self._workers[incident_id] = task
        task.add_done_callback(lambda t, i=incident_id: self._workers.pop(i, None))
        return True

    async def _run_worker(self, iid: int) -> None:
        # Let correlated alerts join before investigating. A latency fault on orders-api shows up on
        # the gateway one collection cycle (5 s) before orders-api's own alert, so the wait must be
        # longer than one cycle, else the Investigator sees only the downstream symptom (live #75).
        if self.settle_seconds > 0:
            await self._sleep(self.settle_seconds)
        await self.process_incident(iid)

    async def wait_idle(self) -> None:
        """Wait until every worker task has finished."""
        while self._workers:
            await asyncio.gather(*list(self._workers.values()), return_exceptions=True)

    def _recover(self) -> None:
        for r in self.db.query("SELECT id FROM incidents WHERE state=? ORDER BY id", (OPEN,)):
            self.schedule(r["id"])

    async def _escalate_orphans(self) -> list[int]:
        """Escalate incidents a previous backend process left mid-flight.

        An incident in investigating / awaiting_approval / remediating / verifying has no
        worker after a restart, and the Correlator keeps attaching new alerts to it, so it
        would block every later incident on that service. Replaying a half-done action after
        a restart is not safe, so the incident is escalated to the Operator and its pending
        approvals and planned actions are cancelled.
        """
        in_flight = (INVESTIGATING, AWAITING_APPROVAL, REMEDIATING, VERIFYING)
        rows = self.db.query(
            f"SELECT id FROM incidents WHERE state IN ({','.join('?' * len(in_flight))}) ORDER BY id",
            in_flight)
        done: list[int] = []
        for r in rows:
            iid = r["id"]
            if iid in self._scheduled:
                continue
            await self.escalate_unfinished(iid, "interrupted by a backend restart; needs Operator review")
            done.append(iid)
        if done:
            log.warning("escalated %d incident(s) interrupted by a restart: %s", len(done), done)
        return done

    async def escalate_unfinished(self, iid: int, reason: str) -> PipelineOutcome:
        """Escalate an unfinished incident to the Operator without running its plan.

        Its pending approvals and planned actions are cancelled first, so nothing can be
        executed for it afterwards. Used for incidents left mid-flight by a restart and by the
        live reset (``sentinel.live_reset``). Audit entries are kept; nothing is deleted.
        """
        if self.approvals is not None:
            for a in self.db.query("SELECT id FROM approvals WHERE incident_id=? AND status='pending'",
                                   (iid,)):
                try:
                    self.approvals.cancel(a["id"])
                except Exception:  # noqa: BLE001  (decided concurrently)
                    log.debug("cancel of approval %s failed", a["id"], exc_info=True)
        self.db.execute(
            "UPDATE actions SET status='cancelled' WHERE incident_id=? AND status IN "
            "('planned','awaiting_approval','approved','deferred')", (iid,))
        return await self._escalate(iid, reason)

    # ================================================================== lifecycle
    async def start(self) -> None:
        """Run ``run_forever`` in the background (idempotent)."""
        if self._main_task is None or self._main_task.done():
            self._main_task = asyncio.get_running_loop().create_task(
                self.run_forever(), name="pipeline-main")
            await asyncio.sleep(0)  # let it subscribe and start its loops

    async def stop(self) -> None:
        self._queue.put_nowait(_STOP)
        main, self._main_task = self._main_task, None
        if main is not None:
            try:
                await asyncio.wait_for(main, 5)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                main.cancel()
                await asyncio.gather(main, return_exceptions=True)
        workers = list(self._workers.values())
        for t in workers:
            t.cancel()
        await asyncio.gather(*workers, return_exceptions=True)

    async def run_forever(self) -> None:
        if self._running:
            return
        self._running = True
        if self.collector is not None and self.detector is not None and not self._subscribed:
            self.collector.subscribe(self.on_samples)
            self._subscribed = True
        try:
            await self._escalate_orphans()
        except Exception:  # noqa: BLE001
            log.exception("escalating interrupted incidents failed")
        self._recover()
        self._start_loops()
        try:
            while True:
                ev = await self._queue.get()
                if ev is _STOP:
                    break
                try:
                    await self.handle_alert_event(ev)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    log.exception("alert event handling failed")
        finally:
            self._running = False
            loops, self._loop_tasks = self._loop_tasks, []
            for t in loops:
                t.cancel()
            await asyncio.gather(*loops, return_exceptions=True)

    # ================================================================== periodic hooks
    def _hooks(self) -> dict[str, Callable[[], Awaitable[Any]]]:
        hooks: dict[str, Callable[[], Awaitable[Any]]] = {}
        if self.autoscaler is not None:
            hooks["autoscaler"] = self._tick_autoscaler
        if self.slo is not None:
            hooks["slo"] = lambda: asyncio.to_thread(self.slo.evaluate)
        if self.predictor is not None:
            hooks["predictor"] = self._tick_predictor
        if self.log_analyzer is not None:
            hooks["log_analyzer"] = self._tick_log_analyzer
        hooks["retention"] = self._tick_retention
        return hooks

    def _start_loops(self) -> None:
        loop = asyncio.get_running_loop()
        for name in self._hooks():
            self._loop_tasks.append(loop.create_task(self._periodic(name), name=f"loop-{name}"))

    async def _periodic(self, name: str) -> None:
        interval = float(self.intervals.get(name, 10.0))
        while True:
            try:
                await self.tick(name)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("periodic hook %s failed", name)
            await asyncio.sleep(interval)

    async def tick(self, name: str) -> Any:
        """Run one periodic hook once (also used by the loops and by tests)."""
        return await self._hooks()[name]()

    async def _tick_retention(self) -> dict[str, int]:
        seconds = float(self.settings.retention_hours) * 3600.0
        return await asyncio.to_thread(self.db.purge_older_than, seconds, self._clock())

    async def _tick_log_analyzer(self) -> list[Any]:
        found = await asyncio.to_thread(self.log_analyzer.process)
        for a in found:
            self._emit(EVENT_ALERT, {"kind": "log_pattern", **a.to_dict()})
        return found

    async def _tick_predictor(self) -> list[int]:
        """Evaluate predictions and send unattached predictive alerts down the incident path."""
        await asyncio.to_thread(self.predictor.evaluate)
        rows = self.db.query(
            "SELECT * FROM alerts WHERE method='predictive' AND state='active' "
            "AND incident_id IS NULL ORDER BY id")
        attached: list[int] = []
        for r in rows:
            alert = Alert(id=r["id"], service=r["service"], metric=r["metric"],
                          observed=r["observed"] or 0.0, baseline=r["baseline"], method=r["method"],
                          state=r["state"], first_ts=r["first_ts"], last_ts=r["last_ts"])
            try:
                iid = await self.handle_alert_event(AlertEvent("raised", alert))
            except Exception:  # noqa: BLE001
                log.exception("could not attach predictive alert %s", r["id"])
                continue
            if iid is not None:
                attached.append(iid)
        return attached

    async def _tick_autoscaler(self) -> list[Any]:
        """Hand the Autoscaler's scale decisions to the Executor (which applies the Safeguards)."""
        decisions = await asyncio.to_thread(self.autoscaler.evaluate)
        busy = self._services_in_open_incidents() if decisions else set()
        results = []
        for d in decisions:
            if d.get("target") in busy:
                # Incident response owns this service right now. A demand-based scale-out here
                # would not remove a fault inside the container (a CPU hog makes the demand) and
                # would put the incident's own recovery action into the target's cool-down.
                log.info("autoscaler: %s skipped for %s (open incident)", d.get("direction"), d.get("target"))
                continue
            params = {**(d.get("params") or {}), "source": d.get("source", "autoscaler"),
                      "direction": d.get("direction", "scale_up")}  # Executor normalises
            action = RecoveryAction(type=d.get("type", "scale"), target=d["target"],
                                    reason=d.get("reason", ""), params=params,
                                    created_ts=self._clock())
            self._persist_action(None, action)
            result = await self.executor.apply(action)
            results.append(result)
            if result.ok and "replicas" in params:
                self.autoscaler.set_replicas(action.target, params["replicas"])
        return results


def _log_task_error(task: "asyncio.Task") -> None:
    if not task.cancelled() and task.exception() is not None:
        log.error("pipeline async subscriber failed", exc_info=task.exception())
