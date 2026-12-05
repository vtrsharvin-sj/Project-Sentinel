"""In-process end-to-end tests: Collector -> Detector -> Correlator -> pipeline -> Executor -> Verifier.

Everything is real except Docker (FakeDockerClient), HTTP (FakeHttpClient) and the LLM (a scripted
fake). A shared fake clock and an injected stabilisation sleep keep the scenarios deterministic and
fast: the "sleep" before verification simply collects a fresh, healthy sample.
"""
import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from sentinel import audit as audit_events
from sentinel.approvals import ApprovalService
from sentinel.audit import AuditLog
from sentinel.collector import Collector
from sentinel.config import Settings
from sentinel.correlator import Correlator
from sentinel.db import Database
from sentinel.detector import Detector
from sentinel.executor import Executor
from sentinel.graph import DependencyGraph
from sentinel.investigator import Investigator
from sentinel.knowledge import KnowledgeBase
from sentinel.pipeline import IncidentPipeline
from sentinel.planner import Planner
from sentinel.reports import build_report, render_markdown
from sentinel.safeguards import Safeguards
from sentinel.verifier import Verifier

from .fakes import FakeDockerClient, FakeHttpClient

SERVICES_YAML = Path(__file__).resolve().parents[2] / "config" / "services.yaml"
HEALTHY = {"request_count": 100, "error_count": 0, "request_rate": 10.0,
           "p95_latency_ms": 80.0, "error_rate": 0.0}


class Clock:
    def __init__(self):
        self.now = time.time() - 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class ScriptedLLM:
    """Replies with a fixed diagnosis/plan; cites the latest stored sample as evidence."""
    available = True
    model = "fake-model"

    def __init__(self, db, service, metric, category, action):
        self.db, self.service, self.metric = db, service, metric
        self.category, self.action = category, action
        self.calls = []

    async def chat_json(self, system, user, **kw):
        purpose = kw.get("purpose")
        self.calls.append(purpose)
        if purpose == "investigation":
            row = self.db.query_one(
                "SELECT id FROM metric_samples WHERE service=? AND metric=? ORDER BY id DESC LIMIT 1",
                (self.service, self.metric))
            return json.dumps({
                "root_cause": f"{self.category} in {self.service}", "category": self.category,
                "affected_service": self.service, "confidence": 0.9,
                "evidence": [f"m:{row['id']}"], "recommended_action_type": self.action})
        return json.dumps({"action_type": self.action, "target": self.service,
                           "reason": f"{self.action} {self.service}"})


def build(category, metric, action):
    clock = Clock()
    settings = Settings(stabilization_seconds=0, cool_down_seconds=0, collect_interval=5)
    db = Database(":memory:")
    audit = AuditLog(db)
    graph = DependencyGraph.from_yaml(SERVICES_YAML)
    docker = FakeDockerClient.demo()
    http = FakeHttpClient()
    for svc in ("gateway", "orders-api"):
        http.get_responses[f"http://{svc}:8000/health"] = (200, {"status": "ok"})
        http.get_responses[f"http://{svc}:8000/metrics"] = (200, dict(HEALTHY))
    collector = Collector(docker, http, db, settings, clock=clock)
    detector = Detector(db)
    kb = KnowledgeBase(db)
    llm = ScriptedLLM(db, "orders-api", metric, category, action)
    safeguards = Safeguards(db, audit, settings, clock=clock)
    executor = Executor(docker, db, audit, safeguards, settings, scalable_services={"orders-api"})
    approvals = ApprovalService(db, audit, settings, clock=clock)

    async def stabilise(seconds):  # injected "wait": time passes and a fresh sample is collected
        clock.advance(5)
        await collector.collect_once()

    verifier = Verifier(db, detector, None, audit, settings, sleep=stabilise)
    pipe = IncidentPipeline(
        db=db, audit=audit, settings=settings, graph=graph,
        planner=Planner(llm, knowledge=kb, graph=graph, audit=audit, settings=settings),
        executor=executor, safeguards=safeguards, approvals=approvals, verifier=verifier,
        knowledge=kb, investigator=Investigator(db, audit, llm, knowledge=kb, graph=graph, clock=clock),
        correlator=Correlator(db, graph), detector=detector, collector=collector,
        clock=clock, approval_sweep_interval=0.05, approval_poll_interval=0.02, settle_seconds=0)
    return SimpleNamespace(db=db, audit=audit, docker=docker, http=http, collector=collector,
                           pipe=pipe, kb=kb, approvals=approvals, clock=clock, llm=llm)


async def wait_for(cond, tries=500):
    for _ in range(tries):
        got = cond()
        if got:
            return got
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


def states(e, iid):
    return [x["payload"]["to"] for x in e.audit.query(iid, audit_events.STATE_CHANGE, limit=100)]


async def run_until_finished(e, during=None):
    """Collect once (the fault is already in place) and let the pipeline finish the incident."""
    await e.pipe.start()
    try:
        e.clock.advance(5)
        await e.collector.collect_once()
        iid = (await wait_for(lambda: e.db.query("SELECT id FROM incidents")))[0]["id"]
        extra = [during(iid)] if during else []

        async def finish():
            await wait_for(lambda: e.db.query(
                "SELECT 1 FROM incidents WHERE state IN ('resolved','escalated')"), tries=1000)
            await e.pipe.wait_idle()

        await asyncio.wait_for(asyncio.gather(finish(), *extra), 10)
    finally:
        await e.pipe.stop()
    assert len(e.db.query("SELECT id FROM incidents")) == 1
    return iid

def assert_report_and_knowledge(e, iid, action, category):
    report = build_report(e.db, iid)
    assert report.status == "resolved" and report.root_cause.category.value == category
    assert [a.type for a in report.actions] == [action] and report.actions[0].status == "executed"
    assert report.verification is not None and report.verification.passed is True
    md = render_markdown(report)
    assert "orders-api" in md and action in md
    kb = e.kb.list()
    assert len(kb) == 1
    assert kb[0]["outcome"] == "resolved" and kb[0]["action"] == action
    assert kb[0]["category"] == category and kb[0]["service"] == "orders-api"
    return report


async def test_crash_is_auto_restarted_and_resolved():
    e = build("crash", "container_up", "restart")
    try:
        e.docker.containers.get("orders-api").status = "exited"  # the crash
        iid = await run_until_finished(e)

        assert e.db.get("incidents", iid)["state"] == "resolved"
        assert states(e, iid) == ["investigating", "remediating", "verifying", "resolved"]
        assert e.docker.calls == [("restart", "orders-api")]
        assert e.docker.containers.get("orders-api").status == "running"
        assert e.approvals.list_pending() == []  # restart is automatic
        assert e.audit.count(iid, audit_events.ACTION_EXECUTED) == 1
        assert e.audit.count(iid, audit_events.APPROVAL) == 0
        verification = e.audit.query(iid, audit_events.VERIFICATION)
        assert len(verification) == 1 and verification[0]["payload"]["passed"] is True
        assert e.llm.calls == ["investigation", "planning"]
        assert_report_and_knowledge(e, iid, "restart", "crash")
    finally:
        e.db.close()


async def test_bad_deployment_needs_approval_then_rolls_back_and_resolves():
    e = build("bad_deployment", "error_rate", "rollback")
    try:
        e.db.insert("deployments", {"service": "orders-api", "image_tag": "latest",
                                    "previous_tag": "v1", "ts": e.clock.now - 100})
        bad = dict(HEALTHY, error_rate=0.4, error_count=40)
        e.http.get_responses["http://orders-api:8000/metrics"] = (200, bad)

        async def operator(iid):
            pending = await wait_for(e.approvals.list_pending)
            # nothing touches Docker while the Operator has not decided
            assert e.docker.calls == []
            assert e.db.get("incidents", iid)["state"] == "awaiting_approval"
            e.http.get_responses["http://orders-api:8000/metrics"] = (200, dict(HEALTHY))  # the fix works
            e.approvals.approve(pending[0].id, "alice")

        iid = await run_until_finished(e, operator)

        assert e.db.get("incidents", iid)["state"] == "resolved"
        assert states(e, iid) == ["investigating", "awaiting_approval", "remediating",
                                  "verifying", "resolved"]
        assert ("run", "orders-api", "orders-api:v1") in e.docker.calls
        assert e.docker.containers.get("orders-api").image_ref == "orders-api:v1"
        last = e.db.query_one("SELECT * FROM deployments ORDER BY id DESC LIMIT 1")
        assert (last["image_tag"], last["previous_tag"]) == ("v1", "latest")

        action_id = e.db.query("SELECT id FROM actions WHERE incident_id=?", (iid,))[0]["id"]
        approval = e.approvals.get_for_action(action_id)
        assert approval.status == "approved" and approval.operator == "alice"
        assert e.audit.count(iid, audit_events.APPROVAL) == 1
        assert e.audit.count(iid, audit_events.ACTION_EXECUTED) == 1
        assert e.audit.query(iid, audit_events.VERIFICATION)[0]["payload"]["passed"] is True
        report = assert_report_and_knowledge(e, iid, "rollback", "bad_deployment")
        assert report.actions[0].approval_status == "approved"
        assert report.actions[0].approval_operator == "alice"
    finally:
        e.db.close()
