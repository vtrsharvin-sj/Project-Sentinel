"""Planner tests with a mocked LLM (Requirements 5.1-5.3, 6.4, 6.5, 10.4)."""
from __future__ import annotations

import json

import pytest

from sentinel.audit import PLANNER_DECISION, AuditLog
from sentinel.db import Database
from sentinel.graph import DependencyGraph
from sentinel.llm import LLMUnavailable
from sentinel.planner import ACTION_ALLOWLIST, SENSITIVE_ACTIONS, Planner, validate_proposal
from sentinel.report import RootCauseReport

KNOWN = {"gateway", "orders-api", "postgres", "redis"}
SCALABLE = {"orders-api"}


class FakeLLM:
    def __init__(self, reply=None, available=True, error=None):
        self.reply, self.available, self.error = reply, available, error
        self.calls = []

    async def chat_json(self, system, user, **kw):
        self.calls.append(user)
        if self.error:
            raise self.error
        return self.reply if isinstance(self.reply, str) else json.dumps(self.reply)


class FakeKnowledge:
    def find_similar(self, query, limit=3):
        return [{"service": "orders-api", "category": "cpu_saturation", "root_cause": "hog",
                 "action": "restart", "outcome": "resolved", "ttr_seconds": 12},
                {"service": "orders-api", "category": "cpu_saturation", "root_cause": "x",
                 "action": "scale", "outcome": "unresolved", "ttr_seconds": None}]


def make_report(category="cpu_saturation", service="orders-api"):
    return RootCauseReport(root_cause="cpu hog", category=category, affected_service=service,
                           confidence=0.8, evidence=["m:1"], recommended_action_type="restart")


@pytest.fixture
def env():
    db = Database(":memory:")
    audit = AuditLog(db)
    graph = DependencyGraph.from_config({"services": {
        "gateway": {"depends_on": ["orders-api"]},
        "orders-api": {"depends_on": ["postgres", "redis"], "scalable": True},
        "postgres": {}, "redis": {}}})
    return audit, graph


def planner(env, llm, knowledge=None):
    audit, graph = env
    from sentinel import analyzer
    return Planner(llm, analyzer, knowledge, graph, audit, None)


def plan_json(t="restart", target="orders-api", reason="because"):
    return {"action_type": t, "target": target, "reason": reason}


def test_constants():
    assert ACTION_ALLOWLIST == ("restart", "scale", "rollback", "isolate")
    assert SENSITIVE_ACTIONS == ("rollback", "isolate")


async def test_valid_llm_proposal(env):
    llm = FakeLLM(plan_json("restart"))
    a = await planner(env, llm, FakeKnowledge()).plan({"id": None}, make_report(), [])
    assert (a.type, a.target, a.params["source"]) == ("restart", "orders-api", "llm")
    assert a.reason == "because"
    # successful similar incident is in context, unsuccessful one is not
    ctx = llm.calls[0]
    assert "similar_successful_incidents" in ctx and '"restart"' in ctx and "unresolved" not in ctx
    entries = env[0].query(type=PLANNER_DECISION)
    assert len(entries) == 1 and entries[0]["payload"]["source"] == "llm"


async def test_scale_first_for_cpu_hog_is_replaced_by_restart(env):
    """Regression (task 19.1): the LLM chose scale first, then the restart waited out the cool-down."""
    a = await planner(env, FakeLLM(plan_json("scale"))).plan({}, make_report(), [])
    assert (a.type, a.params["source"]) == ("restart", "rule_based")
    notes = env[0].query(type=PLANNER_DECISION)[0]["payload"]["notes"]
    assert any("before a restart" in n for n in notes)


async def test_scale_allowed_after_restart_was_tried(env):
    a = await planner(env, FakeLLM(plan_json("scale"))).plan({}, make_report(), [("restart", "orders-api")])
    assert (a.type, a.params["source"]) == ("scale", "llm")


def test_scale_before_restart_only_for_restart_first_categories():
    from sentinel.planner import scale_before_restart as sbr
    p = {"action_type": "scale", "target": "orders-api"}
    assert sbr(p, "cpu_saturation", []) is not None
    assert sbr(p, "cpu_saturation", [("restart", "orders-api")]) is None
    assert sbr({"action_type": "restart", "target": "orders-api"}, "cpu_saturation", []) is None
    assert sbr(p, "bad_deployment", []) is None  # rollback-first order does not include scale


async def test_not_allowlisted_falls_back(env):
    a = await planner(env, FakeLLM(plan_json("delete_volume"))).plan({}, make_report(), [])
    assert (a.type, a.params["source"]) == ("restart", "rule_based")


async def test_unknown_target_falls_back(env):
    a = await planner(env, FakeLLM(plan_json("restart", "mystery"))).plan({}, make_report(), [])
    assert (a.target, a.params["source"]) == ("orders-api", "rule_based")


async def test_scale_non_scalable_falls_back(env):
    rep = make_report("crash", "postgres")
    a = await planner(env, FakeLLM(plan_json("scale", "postgres"))).plan({}, rep, [])
    assert (a.type, a.target, a.params["source"]) == ("restart", "postgres", "rule_based")


async def test_repeated_action_falls_back(env):
    attempted = [{"type": "restart", "target": "orders-api"}]
    a = await planner(env, FakeLLM(plan_json("restart"))).plan({}, make_report(), attempted)
    assert (a.type, a.params["source"], a.attempt) == ("scale", "rule_based", 2)


async def test_llm_down_uses_analyzer(env):
    for llm in (FakeLLM(available=False), FakeLLM(error=LLMUnavailable("down"))):
        a = await planner(env, llm).plan({}, make_report(), [])
        assert (a.type, a.params["source"]) == ("restart", "rule_based")


async def test_invalid_json_falls_back(env):
    a = await planner(env, FakeLLM("not json")).plan({}, make_report(), [])
    assert a.params["source"] == "rule_based"


async def test_alternative_differs_from_attempted(env):
    attempted = [("restart", "orders-api")]
    a = await planner(env, FakeLLM(plan_json("restart")), None).plan({}, make_report(), attempted)
    assert (a.type, a.target) not in set(attempted)
    # same type on a different target is allowed
    b = await planner(env, FakeLLM(plan_json("restart", "redis"))).plan({}, make_report(), attempted)
    assert (b.type, b.target, b.params["source"]) == ("restart", "redis", "llm")


async def test_exhausted_returns_none(env):
    attempted = [("restart", "orders-api"), ("scale", "orders-api")]
    p = planner(env, FakeLLM(plan_json("restart")))
    assert await p.plan({"id": 7}, make_report(), attempted) is None
    entry = env[0].query(type=PLANNER_DECISION)[-1]
    assert entry["payload"]["outcome"] == "exhausted" and entry["incident_id"] == 7


async def test_sensitive_rollback_for_bad_deployment(env):
    rep = make_report("bad_deployment")
    a = await planner(env, FakeLLM(available=False)).plan({}, rep, [])
    assert a.type == "rollback" and a.type in SENSITIVE_ACTIONS


def test_validate_proposal_pure():
    v = lambda p, att=(): validate_proposal(p, KNOWN, SCALABLE, att)  # noqa: E731
    assert v({"action_type": "restart", "target": "redis"}) is None
    assert v({"action_type": "format", "target": "redis"})
    assert v({"action_type": "restart", "target": "nope"})
    assert v({"action_type": "scale", "target": "redis"})
    assert v({"action_type": "scale", "target": "orders-api"}) is None
    assert v({"action_type": "restart", "target": "redis"}, [("restart", "redis")])
    assert v({"action_type": "restart", "target": "redis"}, [("restart", "postgres")]) is None
