"""Tests for the incident pipeline state machine (Requirements 4.10, 5.9, 5.10, 6.3, 6.4, 6.6, 6.7, 10.1, 10.2)."""
import asyncio
import itertools
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from sentinel import audit as audit_events
from sentinel.approvals import ApprovalService
from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.correlator import Correlator
from sentinel.db import Database
from sentinel.detector import AlertEvent
from sentinel.executor import Executor
from sentinel.graph import DependencyGraph
from sentinel.investigator import Investigator
from sentinel.knowledge import KnowledgeBase
from sentinel.llm import LLMUnavailable
from sentinel.models import Alert, RecoveryAction
from sentinel.pipeline import (STATES, TERMINAL_STATES, TRANSITIONS, IncidentPipeline,
                               InvalidTransition, is_valid_transition, validate_transition)
from sentinel.planner import Planner
from sentinel.safeguards import Safeguards
from sentinel.verifier import VerificationResult

from .fakes import FakeDockerClient

SERVICES_YAML = Path(__file__).resolve().parents[2] / "config" / "services.yaml"

# Independent statement of the allowed transitions (design.md, "Incident state machine").
EXPECTED = {
    ("open", "investigating"),
    ("investigating", "awaiting_approval"), ("investigating", "remediating"),
    ("investigating", "escalated"),
    ("awaiting_approval", "remediating"), ("awaiting_approval", "escalated"),
    ("remediating", "verifying"), ("remediating", "escalated"),
    ("verifying", "resolved"), ("verifying", "investigating"), ("verifying", "escalated"),
}


# -- transition table ---------------------------------------------------------------

@pytest.mark.parametrize("frm,to", list(itertools.product(STATES, STATES)))
def test_transition_table_matches_design(frm, to):
    allowed = (frm, to) in EXPECTED
    assert is_valid_transition(frm, to) is allowed
    if allowed:
        validate_transition(frm, to)
    else:
        with pytest.raises(InvalidTransition):
            validate_transition(frm, to)


def test_terminal_states_have_no_exit_and_unknown_states_rejected():
    for s in TERMINAL_STATES:
        assert TRANSITIONS[s] == frozenset()
    with pytest.raises(InvalidTransition):
        validate_transition("open", "banana")
    with pytest.raises(InvalidTransition):
        validate_transition("banana", "open")


# -- fakes ----------------------------------------------------------------------------

class Clock:
    def __init__(self):
        self.now = time.time()

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class NoLLM:
    available = False
    model = None

    async def chat_json(self, *a, **kw):  # pragma: no cover - never called
        raise AssertionError("LLM must not be called")


class DownLLM:
    available = True
    model = "down"

    async def chat_json(self, *a, **kw):
        raise LLMUnavailable("connection refused")


class ScriptLLM:
    available = True
    model = "mock-model"

    def __init__(self, investigation, plan):
        self.replies = {"investigation": investigation, "planning": plan}
        self.calls = []

    async def chat_json(self, system, user, **kw):
        self.calls.append(kw.get("purpose"))
        return self.replies[kw["purpose"]]


class ScriptedPlanner:
    def __init__(self, *actions):
        self.actions = list(actions)
        self.seen = []

    async def plan(self, incident, report, attempted):
        self.seen.append([(a.type, a.target) for a in attempted])
        if not self.actions:
            return None
        type_, target = self.actions.pop(0)
        return RecoveryAction(type=type_, target=target, reason="scripted", attempt=len(attempted) + 1)


class StubVerifier:
    def __init__(self, *results):
        self.results = list(results)
        self.calls = []

    async def verify(self, incident, target_service):
        self.calls.append((incident["id"], target_service))
        ok = self.results.pop(0) if len(self.results) > 1 else self.results[0]
        return VerificationResult(ok, "ok" if ok else "still failing", {}, ok, [])


class RecordingNotifier:
    def __init__(self):
        self.sent = []

    async def notify(self, event, incident):
        self.sent.append((event, dict(incident)))
        return True

    @property
    def events(self):
        return [e for e, _ in self.sent]


class RecordingPostmortem:
    def __init__(self):
        self.resolved = []

    async def on_resolved(self, incident_id):
        self.resolved.append(incident_id)


def build(*, planner="rule", verifier=None, llm=None, graph_cls=DependencyGraph, **settings):
    settings.setdefault("stabilization_seconds", 0)
    settings.setdefault("cool_down_seconds", 0)
    s = Settings(**settings)
    clock = Clock()
    db = Database(":memory:")
    audit = AuditLog(db)
    graph = graph_cls.from_yaml(SERVICES_YAML)
    kb = KnowledgeBase(db)
    llm = llm or NoLLM()
    docker = FakeDockerClient.demo()
    sg = Safeguards(db, audit, s, clock=clock)
    ex = Executor(docker, db, audit, sg, s, scalable_services={"orders-api"})
    approvals = ApprovalService(db, audit, s, clock=clock)
    inv = Investigator(db, audit, llm, knowledge=kb, graph=graph)
    if planner == "rule":
        planner = Planner(llm, knowledge=kb, graph=graph, audit=audit, settings=s)
    notifier, postmortem = RecordingNotifier(), RecordingPostmortem()
    sleeps = []

    async def fake_sleep(seconds):
        sleeps.append((seconds, db.query_one("SELECT state FROM incidents ORDER BY id DESC")["state"]))
        clock.advance(seconds + 0.1)

    pipe = IncidentPipeline(
        db=db, audit=audit, settings=s, graph=graph, planner=planner, executor=ex, safeguards=sg,
        approvals=approvals, verifier=verifier or StubVerifier(True), knowledge=kb,
        investigator=inv, correlator=Correlator(db, graph), notifier=notifier, postmortem=postmortem,
        clock=clock, sleep=fake_sleep, approval_sweep_interval=0.05, approval_poll_interval=0.02,
        settle_seconds=0)
    events = []
    pipe.subscribe(events.append)
    return SimpleNamespace(pipe=pipe, db=db, audit=audit, docker=docker, kb=kb, approvals=approvals,
                           notifier=notifier, postmortem=postmortem, clock=clock, events=events,
                           sleeps=sleeps, settings=s, sg=sg, llm=llm)


@pytest.fixture
def env():
    e = build()
    yield e
    e.db.close()


def make_incident(e, alerts=(("orders-api", "cpu_percent", 98.0),)):
    now = e.clock.now
    iid = e.db.insert("incidents", {"state": "open", "severity": 50, "created_ts": now - 30,
                                    "root_candidate": alerts[0][0]})
    for service, metric, observed in alerts:
        e.db.insert("metric_samples", {"ts": now - 10, "service": service, "metric": metric,
                                       "value": observed})
        e.db.insert("alerts", {"incident_id": iid, "service": service, "metric": metric,
                               "observed": observed, "baseline": 20.0, "method": "zscore",
                               "state": "active", "first_ts": now - 25, "last_ts": now - 10})
    return iid


def state_path(e, iid):
    return [x["payload"]["to"] for x in e.audit.query(iid, audit_events.STATE_CHANGE, limit=100)]


def event_states(e, iid):
    return [x["data"]["state"] for x in e.events if x["type"] == "incident" and x["data"]["id"] == iid]


def action_rows(e, iid):
    return e.db.query("SELECT * FROM actions WHERE incident_id=? ORDER BY id", (iid,))


async def wait_for(cond, tries=500):
    for _ in range(tries):
        got = cond()
        if got:
            return got
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


def add_rollback_target(e):
    e.db.insert("deployments", {"service": "orders-api", "image_tag": "latest",
                                "previous_tag": "v1", "ts": e.clock.now - 100})


# -- auto path ------------------------------------------------------------------------

async def test_auto_restart_resolves(env):
    iid = make_incident(env)
    out = await env.pipe.process_incident(iid)

    assert out.outcome == "resolved" and out.state == "resolved"
    assert ("restart", "orders-api") in env.docker.calls
    row = env.db.get("incidents", iid)
    assert row["state"] == "resolved" and row["resolved_ts"] == env.clock.now
    assert row["ttr_seconds"] == pytest.approx(30.0) and row["rank"] is None
    assert state_path(env, iid) == ["investigating", "remediating", "verifying", "resolved"]
    assert event_states(env, iid) == ["investigating", "remediating", "verifying", "resolved"]
    kb = env.kb.list()
    assert len(kb) == 1 and kb[0]["outcome"] == "resolved" and kb[0]["action"] == "restart"
    assert kb[0]["category"] == "cpu_saturation" and kb[0]["ttr_seconds"] == pytest.approx(30.0)
    assert env.notifier.events == ["incident_resolved"]
    assert env.postmortem.resolved == [iid]
    assert [r["status"] for r in action_rows(env, iid)] == ["executed"]
    # report stored with the incident and verification called for the target
    assert env.db.query_one("SELECT source FROM reports WHERE incident_id=?", (iid,))["source"] == "rule_based"
    assert env.pipe.verifier.calls == [(iid, "orders-api")]
    assert env.approvals.list_pending() == []
    recs = [e for e in env.audit.query(incident_id=iid, limit=500) if e["type"] == "record_stored"]
    assert len(recs) == 1 and recs[0]["payload"]["outcome"] == "resolved"
    assert recs[0]["payload"]["report"] is True


async def test_finished_incident_is_not_processed_again(env):
    iid = make_incident(env)
    await env.pipe.process_incident(iid)
    again = await env.pipe.process_incident(iid)
    assert again.outcome == "skipped"
    assert len(action_rows(env, iid)) == 1


async def test_failing_subscriber_does_not_break_pipeline(env):
    def boom(event):
        raise RuntimeError("ws down")

    env.pipe.subscribe(boom)
    iid = make_incident(env)
    assert (await env.pipe.process_incident(iid)).outcome == "resolved"


# -- sensitive actions and approvals --------------------------------------------------

async def test_sensitive_action_approved_then_resolved():
    e = build(planner=ScriptedPlanner(("rollback", "orders-api")))
    add_rollback_target(e)
    iid = make_incident(e)

    async def approve():
        pending = await wait_for(e.approvals.list_pending)
        # nothing executed while waiting for the Operator
        assert e.docker.calls == [] and e.db.get("incidents", iid)["state"] == "awaiting_approval"
        e.approvals.approve(pending[0].id, "alice")

    out, _ = await asyncio.gather(e.pipe.process_incident(iid), approve())
    assert out.outcome == "resolved"
    assert ("run", "orders-api", "orders-api:v1") in e.docker.calls
    assert state_path(e, iid) == ["investigating", "awaiting_approval", "remediating",
                                  "verifying", "resolved"]
    approval = e.approvals.get_for_action(action_rows(e, iid)[0]["id"])
    assert approval.status == "approved" and approval.operator == "alice"
    assert approval.impact_preview["action_type"] == "rollback"
    assert approval.impact_preview["dependents"] == ["gateway"]
    assert [x["data"]["status"] for x in e.events if x["type"] == "approval"] == ["pending", "approved"]
    assert e.notifier.events == ["approval_needed", "incident_resolved"]
    assert e.notifier.sent[0][1]["approval_id"] == approval.id
    assert e.audit.count(iid, audit_events.APPROVAL) == 1
    e.db.close()


async def test_sensitive_action_rejected_escalates():
    e = build(planner=ScriptedPlanner(("rollback", "orders-api")))
    add_rollback_target(e)
    iid = make_incident(e)

    async def reject():
        pending = await wait_for(e.approvals.list_pending)
        e.approvals.reject(pending[0].id, "bob", "too risky")

    out, _ = await asyncio.gather(e.pipe.process_incident(iid), reject())
    assert out.outcome == "escalated"
    assert "bob" in out.reason and "too risky" in out.reason
    assert e.docker.calls == []
    assert state_path(e, iid) == ["investigating", "awaiting_approval", "escalated"]
    assert action_rows(e, iid)[0]["status"] == "cancelled"
    assert e.audit.count(iid, audit_events.REJECTION) == 1
    esc = e.audit.query(iid, audit_events.ESCALATION)
    assert len(esc) == 1 and "too risky" in esc[0]["payload"]["reason"]
    assert [x["outcome"] for x in e.kb.list()] == ["unresolved"]
    assert e.notifier.events == ["approval_needed", "incident_escalated"]
    e.db.close()


async def test_expired_approval_escalates():
    e = build(planner=ScriptedPlanner(("isolate", "orders-api")))
    iid = make_incident(e)

    async def let_it_lapse():
        await wait_for(e.approvals.list_pending)
        e.clock.advance(10_000)  # past approval_timeout_seconds; the pipeline's sweep expires it

    out, _ = await asyncio.gather(e.pipe.process_incident(iid), let_it_lapse())
    assert out.outcome == "escalated" and "expired" in out.reason
    assert e.docker.calls == []
    assert state_path(e, iid) == ["investigating", "awaiting_approval", "escalated"]
    assert e.audit.count(iid, audit_events.APPROVAL_EXPIRED) == 1
    assert e.approvals.list_pending() == []
    assert [x["outcome"] for x in e.kb.list()] == ["unresolved"]
    e.db.close()


async def test_refused_action_escalates(env):
    env.docker.containers.get("orders-api").labels.clear()  # no longer managed
    iid = make_incident(env)
    out = await env.pipe.process_incident(iid)
    assert out.outcome == "escalated" and "refused" in out.reason
    assert env.docker.calls == []
    assert env.audit.count(iid, audit_events.ACTION_REFUSED) == 1
    assert state_path(env, iid) == ["investigating", "escalated"]


# -- verification, alternatives and retry limit ---------------------------------------

async def test_failed_verification_tries_alternative_then_resolves():
    e = build(verifier=StubVerifier(False, True))
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "resolved"
    rows = action_rows(e, iid)
    assert [(r["type"], r["target"]) for r in rows] == [("restart", "orders-api"), ("scale", "orders-api")]
    assert len({(r["type"], r["target"]) for r in rows}) == 2  # alternative differs from the first
    assert ("restart", "orders-api") in e.docker.calls and ("run", "orders-api-2", "orders-api:latest") in e.docker.calls
    assert state_path(e, iid) == ["investigating", "remediating", "verifying", "investigating",
                                  "remediating", "verifying", "resolved"]
    assert e.kb.list()[0]["action"] == "scale"
    assert len(e.pipe.verifier.calls) == 2
    e.db.close()


async def test_retry_limit_escalates():
    e = build(verifier=StubVerifier(False), retry_limit=2)
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "escalated" and "retry limit of 2" in out.reason
    assert len(action_rows(e, iid)) == 2 and len(out.actions) == 2
    assert state_path(e, iid)[-1] == "escalated"
    assert [x["outcome"] for x in e.kb.list()] == ["unresolved"]
    assert e.notifier.events == ["incident_escalated"]
    assert e.db.get("incidents", iid)["resolved_ts"] is None
    e.db.close()


async def test_default_retry_limit_is_three_and_planner_sees_attempts():
    planner = ScriptedPlanner(("restart", "orders-api"), ("scale", "orders-api"),
                              ("restart", "redis"), ("restart", "postgres"))
    e = build(planner=planner, verifier=StubVerifier(False))
    assert e.settings.retry_limit == 3
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)
    assert out.outcome == "escalated" and len(out.actions) == 3
    assert planner.seen == [[], [("restart", "orders-api")],
                            [("restart", "orders-api"), ("scale", "orders-api")]]
    e.db.close()


async def test_no_alternative_left_escalates():
    e = build(verifier=StubVerifier(False), retry_limit=5)  # rule order for cpu: restart, scale
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)
    assert out.outcome == "escalated" and "no untried" in out.reason
    assert len(action_rows(e, iid)) == 2
    e.db.close()


async def test_planner_without_action_escalates_immediately():
    e = build(planner=ScriptedPlanner())
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)
    assert out.outcome == "escalated" and e.docker.calls == []
    assert state_path(e, iid) == ["investigating", "escalated"]
    e.db.close()


# -- deferral and dry run -------------------------------------------------------------

async def test_deferred_action_is_requeued_after_retry_after():
    e = build(cool_down_seconds=60)
    e.db.insert("actions", {"incident_id": None, "type": "restart", "target": "orders-api",
                            "status": "executed", "attempt": 1, "created_ts": e.clock.now})
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "resolved"
    assert len(e.sleeps) == 1
    delay, state_while_waiting = e.sleeps[0]
    assert delay == pytest.approx(60.0, abs=1.0) and state_while_waiting == "investigating"
    assert e.audit.count(iid, audit_events.ACTION_DEFERRED) == 1
    assert e.docker.calls.count(("restart", "orders-api")) == 1
    assert state_path(e, iid) == ["investigating", "remediating", "verifying", "resolved"]
    e.db.close()


async def test_defer_forever_escalates():
    e = build(cool_down_seconds=60)
    e.db.insert("actions", {"incident_id": None, "type": "restart", "target": "orders-api",
                            "status": "executed", "attempt": 1, "created_ts": e.clock.now})
    e.pipe.max_deferrals = 0
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)
    assert out.outcome == "escalated" and "deferred" in out.reason
    assert e.docker.calls == []
    e.db.close()


async def test_dry_run_records_intent_and_leaves_incident_for_operator():
    e = build(dry_run=True)
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "dry_run" and out.state == "investigating"
    assert e.docker.calls == []
    assert e.audit.count(iid, audit_events.DRY_RUN_ACTION) == 1
    assert e.db.get("incidents", iid)["state"] == "investigating"
    assert action_rows(e, iid)[0]["status"] == "dry_run"
    assert e.kb.list() == [] and e.notifier.events == []
    assert e.pipe.verifier.calls == []
    e.db.close()


async def test_dry_run_sensitive_action_needs_no_approval():
    e = build(dry_run=True, planner=ScriptedPlanner(("rollback", "orders-api")))
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)
    assert out.outcome == "dry_run" and e.docker.calls == []
    assert e.approvals.list_pending() == []
    assert e.audit.count(iid, audit_events.DRY_RUN_ACTION) == 1
    e.db.close()


# -- LLM paths ------------------------------------------------------------------------

async def test_llm_down_falls_back_to_rule_based():
    e = build(llm=DownLLM())
    iid = make_incident(e)
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "resolved"
    assert e.db.query_one("SELECT source FROM reports WHERE incident_id=?", (iid,))["source"] == "rule_based"
    decision = e.audit.query(iid, audit_events.PLANNER_DECISION)[0]["payload"]
    assert decision["source"] == "rule_based" and decision["action_type"] == "restart"
    assert ("restart", "orders-api") in e.docker.calls
    e.db.close()


async def test_llm_path_resolves():
    probe = build()
    iid_probe = make_incident(probe)
    sample = probe.db.query_one("SELECT id FROM metric_samples")["id"]
    probe.db.close()
    llm = ScriptLLM(
        json.dumps({"root_cause": "cpu hog", "category": "cpu_saturation",
                    "affected_service": "orders-api", "confidence": 0.9,
                    "evidence": [f"m:{sample}"], "recommended_action_type": "restart"}),
        json.dumps({"action_type": "restart", "target": "orders-api", "reason": "restart the hog"}))
    e = build(llm=llm)
    iid = make_incident(e)
    assert iid == iid_probe
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "resolved" and llm.calls == ["investigation", "planning"]
    assert e.db.query_one("SELECT source, model FROM reports WHERE incident_id=?", (iid,)) == {
        "source": "llm", "model": "mock-model"}
    assert e.audit.query(iid, audit_events.PLANNER_DECISION)[0]["payload"]["source"] == "llm"
    e.db.close()


# -- multi-service incidents ----------------------------------------------------------

async def test_multi_service_incident_uses_parallel_diagnosis():
    e = build()
    iid = make_incident(e, (("orders-api", "error_rate", 0.4), ("postgres", "health_ok", 0.0)))
    out = await e.pipe.process_incident(iid)

    assert out.outcome == "resolved"
    diagnoses = [m for m in e.audit.query(iid, audit_events.AGENT_MESSAGE, limit=500)
                 if m["payload"].get("message_type") == "diagnosis"
                 and m["payload"].get("sender", "").startswith("diagnosis:")]
    assert {m["payload"]["sender"] for m in diagnoses} == {"diagnosis:orders-api", "diagnosis:postgres"}
    assert e.db.query("SELECT * FROM reports WHERE incident_id=?", (iid,))  # winner stored
    assert ("restart", "postgres") in e.docker.calls  # deepest failing service wins the merge
    assert state_path(e, iid)[0] == "investigating"
    e.db.close()


async def test_investigation_failure_escalates_from_open():
    e = build()
    iid = e.db.insert("incidents", {"state": "open", "severity": 1, "created_ts": e.clock.now})
    out = await e.pipe.process_incident(iid)  # no alerts: nothing to investigate
    assert out.outcome == "escalated"
    assert state_path(e, iid) == ["investigating", "escalated"]
    e.db.close()


# -- alert intake and scheduling ------------------------------------------------------

def raised(service, metric, observed, now):
    return AlertEvent("raised", Alert(service=service, metric=metric, observed=observed, baseline=10.0,
                                      method="rule", first_ts=now, last_ts=now))


async def test_run_forever_schedules_each_new_incident_once():
    e = build()
    now = e.clock.now
    e.db.insert("metric_samples", {"ts": now, "service": "orders-api", "metric": "cpu_percent", "value": 98.0})
    await e.pipe.start()
    try:
        e.pipe.feed_alert_events([
            raised("orders-api", "cpu_percent", 98.0, now),
            raised("postgres", "health_ok", 0.0, now),      # related: joins the same incident
            raised("orders-api", "memory_percent", 95.0, now),
        ])
        await wait_for(lambda: e.db.query("SELECT 1 FROM incidents WHERE state='resolved'"))
        await e.pipe.wait_idle()
    finally:
        await e.pipe.stop()

    incidents = e.db.query("SELECT * FROM incidents")
    assert len(incidents) == 1 and incidents[0]["state"] == "resolved"
    iid = incidents[0]["id"]
    assert e.notifier.events.count("incident_created") == 1
    assert state_path(e, iid).count("investigating") == 1
    assert len(e.db.query("SELECT * FROM alerts WHERE incident_id=?", (iid,))) == 3
    assert len(e.pipe.verifier.calls) == 1
    assert [x["data"]["kind"] for x in e.events if x["type"] == "alert"] == ["raised"] * 3
    assert event_states(e, iid)[0] == "open"


async def test_restart_escalates_incident_left_awaiting_approval_and_frees_new_alerts():
    # Seen on the live server: a redeploy replaced the backend while incident 18 waited for an
    # approval; it stayed awaiting_approval for ever and swallowed every later alert.
    e = build()
    now = e.clock.now
    old = make_incident(e)
    e.db.update("incidents", old, {"state": "awaiting_approval"})
    aid = e.db.insert("actions", {"incident_id": old, "type": "isolate", "target": "gateway",
                                  "reason": "", "status": "awaiting_approval", "attempt": 1,
                                  "created_ts": now})
    appr = e.db.insert("approvals", {"action_id": aid, "incident_id": old, "status": "pending",
                                     "expires_ts": now + 300, "created_ts": now})
    e.db.insert("metric_samples", {"ts": now, "service": "orders-api", "metric": "cpu_percent", "value": 98.0})
    await e.pipe.start()
    try:
        await wait_for(lambda: e.db.get("incidents", old)["state"] == "escalated")
        e.pipe.feed_alert_events([raised("orders-api", "memory_percent", 97.0, now)])
        await wait_for(lambda: e.db.query("SELECT 1 FROM incidents WHERE id>? AND state='resolved'", (old,)))
        await e.pipe.wait_idle()
    finally:
        await e.pipe.stop()
    assert e.db.get("approvals", appr)["status"] == "cancelled"
    assert e.db.get("actions", aid)["status"] == "cancelled"
    esc = e.audit.query(old, audit_events.ESCALATION, limit=5)
    assert esc and "restart" in esc[0]["payload"]["reason"]


async def test_schedule_is_idempotent_per_incident(env):
    iid = make_incident(env)
    assert env.pipe.schedule(iid) is True
    assert env.pipe.schedule(iid) is False
    await env.pipe.wait_idle()
    assert env.db.get("incidents", iid)["state"] == "resolved"
    assert len(action_rows(env, iid)) == 1


async def test_cleared_alert_event_closes_open_incident():
    e = build()
    now = e.clock.now
    ev = raised("orders-api", "cpu_percent", 98.0, now)
    iid = await e.pipe.handle_alert_event(ev)
    e.pipe._scheduled.add(iid)  # keep this test about clearing only
    await e.pipe.handle_alert_event(AlertEvent("cleared", ev.alert))
    assert e.db.get("incidents", iid)["state"] == "resolved"
    e.db.close()


async def test_predictor_hook_sends_predictive_alerts_down_the_incident_path():
    e = build()
    now = e.clock.now
    e.db.insert("metric_samples", {"ts": now, "service": "orders-api", "metric": "memory_percent", "value": 85.0})
    aid = e.db.insert("alerts", {"service": "orders-api", "metric": "memory_percent", "observed": 85.0,
                                 "baseline": 300.0, "method": "predictive", "state": "active",
                                 "first_ts": now, "last_ts": now})

    class StubPredictor:
        def evaluate(self):
            return []

    e.pipe.predictor = StubPredictor()
    attached = await e.pipe.tick("predictor")
    await e.pipe.wait_idle()
    assert len(attached) == 1
    row = e.db.get("incidents", attached[0])
    assert row["type"] == "predicted" and row["state"] == "resolved"
    assert e.db.get("alerts", aid)["incident_id"] == attached[0]
    assert any(m["payload"].get("event") == "predicted_incident"
               for m in e.audit.query(attached[0], audit_events.AGENT_MESSAGE, limit=500))
    assert await e.pipe.tick("predictor") == []  # already attached: nothing new


async def test_autoscaler_hook_applies_scale_actions_through_executor():
    e = build()

    class StubAutoscaler:
        def __init__(self):
            self.replicas = {}

        def evaluate(self):
            return [{"type": "scale", "target": "orders-api", "reason": "cpu high", "source": "autoscaler",
                     "direction": "scale_up", "params": {"replicas": 2, "from_replicas": 1}}]

        def set_replicas(self, service, count):
            self.replicas[service] = count

    e.pipe.autoscaler = StubAutoscaler()
    results = await e.pipe.tick("autoscaler")
    assert [r.status for r in results] == ["executed"]
    assert ("run", "orders-api-2", "orders-api:latest") in e.docker.calls
    assert e.pipe.autoscaler.replicas == {"orders-api": 2}
    e.db.close()


async def test_autoscaler_skips_service_with_open_incident():
    """Regression (task 19.1): an autoscaler scale-out during a CPU hog incident put the
    incident's restart into the 60 s cool-down and left a replica behind."""
    e = build()

    class StubAutoscaler:
        def evaluate(self):
            return [{"type": "scale", "target": "orders-api", "reason": "cpu high", "source": "autoscaler",
                     "direction": "scale_up", "params": {"replicas": 2, "from_replicas": 1}}]

        def set_replicas(self, service, count):
            pass

    e.pipe.autoscaler = StubAutoscaler()
    iid = e.db.insert("incidents", {"state": "investigating", "created_ts": 1.0, "root_candidate": None})
    e.db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "cpu_percent",
                           "state": "active", "first_ts": 1.0, "last_ts": 1.0})
    assert await e.pipe.tick("autoscaler") == []
    assert not any(c[0] == "run" for c in e.docker.calls)
    e.db.update("incidents", iid, {"state": "resolved"})
    assert [r.status for r in await e.pipe.tick("autoscaler")] == ["executed"]
    e.db.close()


async def test_retention_hook_purges_old_samples(env):
    old = env.clock.now - 48 * 3600
    env.db.insert_metric_sample(old, "gateway", "cpu_percent", 1.0)
    env.db.insert_metric_sample(env.clock.now, "gateway", "cpu_percent", 2.0)
    await env.pipe.tick("retention")
    assert [r["value"] for r in env.db.query("SELECT value FROM metric_samples")] == [2.0]


def test_default_settle_time_is_longer_than_one_collection_cycle():
    """A dependent's alert (gateway) can precede the root service's own alert by one collection
    cycle; the worker must wait longer than that before investigating (live incident #75)."""
    import inspect
    default = inspect.signature(IncidentPipeline.__init__).parameters["settle_seconds"].default
    assert default > Settings.model_fields["collect_interval"].default
