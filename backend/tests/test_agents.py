import asyncio
from types import SimpleNamespace

import pytest
from hypothesis import given, strategies as st

from sentinel.agents import (
    ActionResultMessage, Diagnosis, InvestigatorAgent, MessageBus, MonitorAgent, Observation,
    PlanProposal, RemediationAgent, VerificationAgent, agent_activity, merge_diagnoses)
from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.investigator import InvestigationResult
from sentinel.report import RootCauseReport


def report(service, evidence, conf=0.5, category="cpu_saturation"):
    return RootCauseReport(root_cause=f"{service} problem", category=category, affected_service=service,
                           confidence=conf, evidence=evidence, recommended_action_type="restart")


def diag(service, n, conf=0.5, depth=0, category="cpu_saturation"):
    return Diagnosis(incident_id=1, service=service, report=report(service, [f"m:{i}" for i in range(n)], conf, category),
                     evidence_count=n, depth=depth)


class FakeInvestigator:
    """Returns a canned report per service; a barrier proves the calls overlap."""

    def __init__(self, reports, barrier=0):
        self.reports = reports
        self.calls = []
        self.barrier = barrier
        self._arrived = 0
        self._event = asyncio.Event()

    async def investigate(self, incident):
        self.calls.append(incident)
        if self.barrier:
            self._arrived += 1
            if self._arrived >= self.barrier:
                self._event.set()
            await asyncio.wait_for(self._event.wait(), 2)  # deadlocks unless calls run concurrently
        svc = incident["alerts"][0]["service"]
        return InvestigationResult(self.reports[svc], "rule_based", None)


@pytest.fixture
def env():
    db = Database(":memory:")
    audit = AuditLog(db)
    yield SimpleNamespace(db=db, audit=audit, bus=MessageBus(audit))
    db.close()


def alert(service):
    return {"service": service, "metric": "cpu_percent", "observed": 90.0, "first_ts": 1.0, "last_ts": 2.0}


def msgs(env, iid=1):
    return agent_activity(env.audit, iid)


async def test_every_message_audited_with_sender_recipient_type_incident(env):
    mon = MonitorAgent(env.bus)
    q = env.bus.register("investigator")
    await mon.observe(1, [alert("orders-api")])
    assert q.qsize() == 1
    entries = env.audit.query(type="agent_message")
    assert len(entries) == 1
    e = entries[0]
    assert e["incident_id"] == 1
    assert e["payload"]["sender"] == "monitor" and e["payload"]["recipient"] == "investigator"
    assert e["payload"]["message_type"] == "observation"


async def test_single_service_path_no_merge(env):
    inv = FakeInvestigator({"orders-api": report("orders-api", ["m:1", "m:2"])})
    agent = InvestigatorAgent(env.bus, env.audit, inv)
    obs = Observation(incident_id=1, sender="monitor", recipient="investigator",
                      services=["orders-api"], alerts=[alert("orders-api")])
    out = await agent.investigate(obs)
    assert not out.multi_service and out.discarded == [] and out.chosen.evidence_count == 2
    assert len(inv.calls) == 1 and inv.calls[0]["id"] == 1  # whole incident
    types = [m["message_type"] for m in msgs(env)]
    assert "diagnosis_discarded" not in types
    assert types.count("diagnosis") == 2  # agent result + hand-off to remediation


async def test_parallel_diagnosis_per_service(env):
    reports = {s: report(s, ["m:1"]) for s in ("gateway", "orders-api", "postgres")}
    inv = FakeInvestigator(reports, barrier=3)  # all three must be in flight at once
    agent = InvestigatorAgent(env.bus, env.audit, inv)
    alerts = [alert(s) for s in reports]
    out = await agent.investigate(Observation(incident_id=1, alerts=alerts))
    assert out.multi_service and sorted(out.services) == sorted(reports)
    assert len(inv.calls) == 3
    assert {c["alerts"][0]["service"] for c in inv.calls} == set(reports)
    requests = [m for m in msgs(env) if m["message_type"] == "investigation_request"]
    assert len(requests) == 3


async def test_merge_picks_best_evidenced_and_records_conflict(env):
    reports = {
        "orders-api": report("orders-api", ["m:1"], 0.9, "cpu_saturation"),
        "postgres": report("postgres", ["m:1", "m:2", "l:3"], 0.4, "dependency_failure"),
    }
    agent = InvestigatorAgent(env.bus, env.audit, FakeInvestigator(reports))
    out = await agent.investigate(Observation(incident_id=1, alerts=[alert(s) for s in reports]))
    assert out.chosen.service == "postgres" and out.chosen.evidence_count == 3
    assert [d.service for d in out.discarded] == ["orders-api"]
    discarded = [m for m in msgs(env) if m["message_type"] == "diagnosis_discarded"]
    assert len(discarded) == 1
    assert discarded[0]["payload"]["discarded"]["service"] == "orders-api"
    assert discarded[0]["payload"]["disagrees"] is True


def test_merge_tie_breaks_confidence_then_depth():
    a, b = diag("a", 2, 0.5, depth=0), diag("b", 2, 0.7, depth=0)
    assert merge_diagnoses([a, b])[0] is b
    c, d = diag("c", 2, 0.5, depth=1), diag("d", 2, 0.5, depth=3)
    chosen, discarded = merge_diagnoses([c, d])
    assert chosen is d and discarded == [c]
    with pytest.raises(ValueError):
        merge_diagnoses([])


@given(st.lists(st.integers(0, 6), min_size=1, max_size=6))
def test_merge_chosen_has_max_evidence(counts):
    ds = [diag(f"s{i}", n) for i, n in enumerate(counts)]
    chosen, discarded = merge_diagnoses(ds)
    assert chosen.evidence_count == max(counts)
    assert len(discarded) == len(ds) - 1 and chosen not in discarded


async def test_remediation_and_verification_messages(env):
    action = SimpleNamespace(incident_id=1, reason="restart it",
                             model_dump=lambda mode=None: {"type": "restart", "target": "orders-api"})

    class P:
        async def plan(self, incident, rep, attempted):
            return action

    class E:
        async def apply(self, a):
            return SimpleNamespace(status="executed", detail="ok", action_id=7, ok=True)

    class V:
        async def verify(self, incident):
            return SimpleNamespace(resolved=True, detail="healthy", observed={"cpu": 10})

    rem = RemediationAgent(env.bus, P(), E())
    proposal, act = await rem.propose({"id": 1}, diag("orders-api", 1))
    assert isinstance(proposal, PlanProposal) and proposal.action["target"] == "orders-api"
    result = await rem.execute(act)
    assert isinstance(result, ActionResultMessage) and result.ok and result.action_id == 7
    ver = await VerificationAgent(env.bus, V()).verify({"id": 1})
    assert ver.resolved and ver.observed == {"cpu": 10}
    assert [m["message_type"] for m in msgs(env)] == ["plan_proposal", "action_result", "verification"]
