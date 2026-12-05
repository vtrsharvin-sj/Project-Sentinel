"""Multi-agent layer: typed messages, an audited message bus and thin agent wrappers.

Messages travel over in-process asyncio queues. Every message sent through the ``MessageBus`` is
first written to the Audit_Log as an ``agent_message`` entry with sender, recipient, message type
and incident reference (Requirement 17.4).

The Investigator_Agent runs one Diagnosis_Agent per affected service concurrently with
``asyncio.gather`` and merges the results with ``merge_diagnoses`` (Requirements 17.2, 17.3).
The Verification_Agent accepts any object matching ``VerifierLike`` so this module does not
import ``verifier.py``.
"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from typing import Any, Iterable, Literal, Mapping, Optional, Protocol, Sequence

from pydantic import BaseModel, Field

from .audit import AGENT_MESSAGE, AuditLog
from .report import RootCauseReport

log = logging.getLogger(__name__)

MONITOR = "monitor"
INVESTIGATOR = "investigator"
DIAGNOSIS = "diagnosis"
REMEDIATION = "remediation"
VERIFICATION = "verification"


# -- typed messages ------------------------------------------------------------

class AgentMessage(BaseModel):
    incident_id: Optional[int] = None
    sender: str = ""
    recipient: str = ""
    message_type: str = ""


class Observation(AgentMessage):
    """Monitor_Agent output: what the Collector, Detector, Predictor and Log_Analyzer saw."""
    message_type: Literal["observation"] = "observation"
    services: list[str] = Field(default_factory=list)
    alerts: list[dict[str, Any]] = Field(default_factory=list)
    predictions: list[dict[str, Any]] = Field(default_factory=list)
    log_patterns: list[dict[str, Any]] = Field(default_factory=list)


class InvestigationRequest(AgentMessage):
    """Input of a Diagnosis_Agent: the alerts of one service of the incident."""
    message_type: Literal["investigation_request"] = "investigation_request"
    service: str = ""
    services: list[str] = Field(default_factory=list)
    alerts: list[dict[str, Any]] = Field(default_factory=list)


class Diagnosis(AgentMessage):
    message_type: Literal["diagnosis"] = "diagnosis"
    service: str = ""
    report: RootCauseReport
    source: str = "rule_based"
    model: Optional[str] = None
    evidence_count: int = 0      # verified evidence items cited by the report
    depth: int = 0               # dependency depth of the service (tie-break)

    @property
    def confidence(self) -> float:
        return self.report.confidence


class PlanProposal(AgentMessage):
    message_type: Literal["plan_proposal"] = "plan_proposal"
    action: Optional[dict[str, Any]] = None
    reason: str = ""


class ActionResultMessage(AgentMessage):
    message_type: Literal["action_result"] = "action_result"
    status: str = ""
    detail: str = ""
    action_id: Optional[int] = None
    ok: bool = False


class VerificationMessage(AgentMessage):
    message_type: Literal["verification"] = "verification"
    resolved: bool = False
    detail: str = ""
    observed: Optional[Any] = None


# -- message bus ---------------------------------------------------------------

class MessageBus:
    """In-process bus: one asyncio queue per registered agent, every message audited."""

    def __init__(self, audit: AuditLog) -> None:
        self._audit = audit
        self._queues: dict[str, asyncio.Queue[AgentMessage]] = {}

    def register(self, name: str) -> "asyncio.Queue[AgentMessage]":
        return self._queues.setdefault(name, asyncio.Queue())

    async def send(self, message: AgentMessage) -> AgentMessage:
        self._audit.append(AGENT_MESSAGE, incident_id=message.incident_id, payload={
            "sender": message.sender,
            "recipient": message.recipient,
            "message_type": message.message_type,
            "incident_id": message.incident_id,
            "body": message.model_dump(mode="json"),
        })
        queue = self._queues.get(message.recipient)
        if queue is not None:
            queue.put_nowait(message)
        return message

    async def receive(self, name: str, timeout: Optional[float] = None) -> AgentMessage:
        queue = self.register(name)
        if timeout is None:
            return await queue.get()
        return await asyncio.wait_for(queue.get(), timeout)

    def pending(self, name: str) -> int:
        q = self._queues.get(name)
        return q.qsize() if q else 0


def agent_activity(audit: AuditLog, incident_id: int, limit: int = 1000) -> list[dict[str, Any]]:
    """Agent messages of an incident in order, for ``GET /agents/{incident}/activity``."""
    out = []
    for e in audit.query(incident_id=incident_id, type=AGENT_MESSAGE, limit=limit):
        p = e.get("payload") or {}
        out.append({
            "id": e["id"], "ts": e["ts"], "incident_id": e["incident_id"],
            "sender": p.get("sender") or p.get("agent"),
            "recipient": p.get("recipient"),
            "message_type": p.get("message_type") or p.get("event") or "note",
            "payload": p,
        })
    return out


# -- merge rule ----------------------------------------------------------------

def merge_diagnoses(diagnoses: Sequence[Diagnosis]) -> tuple[Diagnosis, list[Diagnosis]]:
    """Pick the diagnosis citing the most verified evidence items.

    Ties break by confidence, then by service depth (deeper wins), then by input order.
    Returns (chosen, discarded). Raises ValueError for an empty input.
    """
    if not diagnoses:
        raise ValueError("no diagnoses to merge")
    best = 0
    for i, d in enumerate(diagnoses):
        b = diagnoses[best]
        if (d.evidence_count, d.confidence, d.depth) > (b.evidence_count, b.confidence, b.depth):
            best = i
    chosen = diagnoses[best]
    return chosen, [d for i, d in enumerate(diagnoses) if i != best]


# -- helpers -------------------------------------------------------------------

def _as_dict(item: Any) -> dict[str, Any]:
    if isinstance(item, Mapping):
        return dict(item)
    if isinstance(item, BaseModel):
        return item.model_dump(mode="json")
    return dict(vars(item))


class DepthLookup(Protocol):
    def depth(self, service: str) -> int: ...


def _depth(graph: Optional[DepthLookup], service: str) -> int:
    if graph is None:
        return 0
    try:
        return int(graph.depth(service))
    except Exception:  # noqa: BLE001 - unknown service
        return 0


# -- agents --------------------------------------------------------------------

class MonitorAgent:
    """Wraps Collector, Detector, Predictor and Log_Analyzer outputs into an Observation."""
    name = MONITOR

    def __init__(self, bus: MessageBus) -> None:
        self.bus = bus

    async def observe(self, incident_id: Optional[int], alerts: Iterable[Any] = (),
                      predictions: Iterable[Any] = (), log_patterns: Iterable[Any] = ()) -> Observation:
        alert_dicts = [_as_dict(a) for a in alerts]
        services = sorted({a["service"] for a in alert_dicts if a.get("service")})
        obs = Observation(
            incident_id=incident_id, sender=self.name, recipient=INVESTIGATOR, services=services,
            alerts=alert_dicts, predictions=[_as_dict(p) for p in predictions],
            log_patterns=[_as_dict(p) for p in log_patterns])
        await self.bus.send(obs)
        return obs


class DiagnosisAgent:
    """Diagnoses one service through the Investigator's LLM / rule-based path."""
    name = DIAGNOSIS

    def __init__(self, bus: MessageBus, investigator: Any, graph: Optional[DepthLookup] = None) -> None:
        self.bus = bus
        self.investigator = investigator
        self.graph = graph

    async def diagnose(self, request: InvestigationRequest, incident: Any = None) -> Diagnosis:
        """Run the investigation. ``incident`` overrides the scoped incident given to the Investigator."""
        scoped = incident if incident is not None else {"alerts": request.alerts}
        result = await self.investigator.investigate(scoped)
        report: RootCauseReport = result.report
        diagnosis = Diagnosis(
            incident_id=request.incident_id, sender=f"{self.name}:{request.service}",
            recipient=INVESTIGATOR, service=request.service or report.affected_service,
            report=report, source=result.source, model=result.model,
            evidence_count=len(set(report.evidence)),
            depth=_depth(self.graph, request.service or report.affected_service))
        await self.bus.send(diagnosis)
        return diagnosis


@dataclass
class InvestigationOutcome:
    chosen: Diagnosis
    discarded: list[Diagnosis] = field(default_factory=list)
    services: list[str] = field(default_factory=list)

    @property
    def multi_service(self) -> bool:
        return len(self.services) > 1


class InvestigatorAgent:
    """Decides whether an incident spans several services and fans out Diagnosis_Agents."""
    name = INVESTIGATOR

    def __init__(self, bus: MessageBus, audit: AuditLog, investigator: Any,
                 graph: Optional[DepthLookup] = None) -> None:
        self.bus = bus
        self.audit = audit
        self.investigator = investigator
        self.graph = graph

    @staticmethod
    def affected_services(alerts: Iterable[Mapping[str, Any]]) -> list[str]:
        return sorted({a["service"] for a in alerts if a.get("service")})

    async def investigate(self, observation: Observation) -> InvestigationOutcome:
        iid = observation.incident_id
        services = observation.services or self.affected_services(observation.alerts)
        if not services:
            raise ValueError("observation has no affected service")

        requests = []
        for svc in services:
            svc_alerts = [a for a in observation.alerts if a.get("service") == svc]
            req = InvestigationRequest(
                incident_id=iid, sender=self.name, recipient=f"{DIAGNOSIS}:{svc}",
                service=svc, services=services, alerts=svc_alerts)
            await self.bus.send(req)
            requests.append(req)

        if len(services) == 1:
            # Single-service path: one Diagnosis_Agent investigates the whole incident, no merge.
            agent = DiagnosisAgent(self.bus, self.investigator, self.graph)
            incident = {"id": iid, "alerts": observation.alerts}
            chosen = await agent.diagnose(requests[0], incident=incident)
            outcome = InvestigationOutcome(chosen, [], services)
        else:
            agents = [DiagnosisAgent(self.bus, self.investigator, self.graph) for _ in requests]
            diagnoses = await asyncio.gather(*(a.diagnose(r) for a, r in zip(agents, requests)))
            chosen, discarded = merge_diagnoses(list(diagnoses))
            self.record_discarded(iid, chosen, discarded)
            outcome = InvestigationOutcome(chosen, discarded, services)

        await self.bus.send(chosen.model_copy(update={
            "sender": self.name, "recipient": REMEDIATION}))
        return outcome

    def record_discarded(self, incident_id: Optional[int], chosen: Diagnosis,
                         discarded: Sequence[Diagnosis]) -> None:
        for d in discarded:
            self.audit.append(AGENT_MESSAGE, incident_id=incident_id, payload={
                "sender": self.name, "recipient": self.name,
                "message_type": "diagnosis_discarded", "incident_id": incident_id,
                "event": "diagnosis_discarded",
                "disagrees": d.report.category != chosen.report.category,
                "discarded": d.model_dump(mode="json"),
                "chosen_service": chosen.service,
                "chosen_evidence_count": chosen.evidence_count,
            })


class RemediationAgent:
    """Planner and Executor behind typed messages. Approval gating stays with the caller."""
    name = REMEDIATION

    def __init__(self, bus: MessageBus, planner: Any, executor: Any) -> None:
        self.bus = bus
        self.planner = planner
        self.executor = executor

    async def propose(self, incident: Any, diagnosis: Diagnosis, attempted: Iterable[Any] = ()) -> tuple[PlanProposal, Any]:
        action = await self.planner.plan(incident, diagnosis.report, attempted)
        proposal = PlanProposal(
            incident_id=diagnosis.incident_id, sender=self.name, recipient=VERIFICATION,
            action=action.model_dump(mode="json") if action is not None else None,
            reason=(getattr(action, "reason", "") if action is not None else "no acceptable action"))
        await self.bus.send(proposal)
        return proposal, action

    async def execute(self, action: Any) -> ActionResultMessage:
        result = await self.executor.apply(action)
        msg = ActionResultMessage(
            incident_id=getattr(action, "incident_id", None), sender=self.name, recipient=VERIFICATION,
            status=result.status, detail=result.detail, action_id=result.action_id,
            ok=bool(getattr(result, "ok", False)))
        await self.bus.send(msg)
        return msg


class VerifierLike(Protocol):
    async def verify(self, incident: Any) -> Any: ...


class VerificationAgent:
    """Wraps a Verifier supplied through the ``VerifierLike`` protocol."""
    name = VERIFICATION

    def __init__(self, bus: MessageBus, verifier: VerifierLike) -> None:
        self.bus = bus
        self.verifier = verifier

    async def verify(self, incident: Any, incident_id: Optional[int] = None,
                     target_service: Optional[str] = None) -> VerificationMessage:
        if target_service is None:
            result = await self.verifier.verify(incident)
        else:
            result = await self.verifier.verify(incident, target_service)
        if incident_id is None:
            incident_id = incident if isinstance(incident, int) else (
                incident.get("id") if isinstance(incident, Mapping) else getattr(incident, "id", None))
        resolved = getattr(result, "resolved", None)
        if resolved is None:
            resolved = getattr(result, "ok", None)
        if resolved is None and isinstance(result, Mapping):
            resolved = result.get("resolved")
        msg = VerificationMessage(
            incident_id=incident_id, sender=self.name, recipient=INVESTIGATOR,
            resolved=bool(resolved), detail=str(getattr(result, "detail", "") or ""),
            observed=getattr(result, "observed", None))
        await self.bus.send(msg)
        return msg
