import json
import time

import pytest
from hypothesis import given, strategies as st

from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.graph import DependencyGraph
from sentinel.investigator import Investigator, verify_evidence
from sentinel.knowledge import KnowledgeBase
from sentinel.llm import LLMUnavailable
from sentinel.report import RootCauseReport


class MockLLM:
    available = True
    model = "mock-model"

    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = 0
        self.last_user = None

    async def chat_json(self, system, user, **kw):
        self.calls += 1
        self.last_user = user
        item = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(item, Exception):
            raise item
        return item


def llm_report(evidence, confidence=0.8, **kw):
    d = dict(root_cause="cpu hog", category="cpu_saturation", affected_service="orders-api",
             confidence=confidence, evidence=evidence, recommended_action_type="restart")
    d.update(kw)
    return json.dumps(d)


@pytest.fixture
def env():
    db = Database(":memory:")
    now = time.time()
    m1 = db.insert_metric_sample(now - 20, "orders-api", "cpu_percent", 97.0)
    m2 = db.insert_metric_sample(now - 10, "orders-api", "cpu_percent", 98.0)
    old = db.insert_metric_sample(now - 3600, "orders-api", "cpu_percent", 10.0)  # outside window
    l1 = db.insert_log_line(now - 15, "orders-api", "error", "ERROR worker 1 stuck")
    iid = db.insert("incidents", {"state": "open", "severity": 50, "created_ts": now - 30})
    db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "cpu_percent",
                         "observed": 98.0, "baseline": 20.0, "method": "zscore", "state": "active",
                         "first_ts": now - 25, "last_ts": now - 10})
    graph = DependencyGraph.from_config({"services": {
        "orders-api": {"depends_on": ["postgres"]}, "postgres": {}}})
    kb = KnowledgeBase(db)
    kb.store(dict(incident_id=99, service="orders-api", category="cpu_saturation",
                  signature=["orders-api:cpu_percent"], root_cause="old", action="restart",
                  outcome="resolved", ttr_seconds=5.0))
    audit = AuditLog(db)
    yield dict(db=db, audit=audit, kb=kb, graph=graph, iid=iid, m1=m1, m2=m2, old=old, l1=l1)
    db.close()


def make(env, llm):
    return Investigator(env["db"], env["audit"], llm, knowledge=env["kb"], graph=env["graph"])


def stored(env):
    return env["db"].query("SELECT * FROM reports")


async def test_valid_llm_report_accepted(env):
    llm = MockLLM(llm_report([f"m:{env['m1']}", f"l:{env['l1']}"]))
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert res.source == "llm" and res.model == "mock-model"
    assert res.report.confidence == pytest.approx(0.8)
    assert res.report.evidence == [f"m:{env['m1']}", f"l:{env['l1']}"]
    rows = stored(env)
    assert len(rows) == 1 and rows[0]["source"] == "llm" and rows[0]["model"] == "mock-model"
    assert env["db"].get("incidents", env["iid"])["state"] == "investigating"
    assert env["audit"].count(env["iid"], "state_change") == 1
    # context contains ids, similar incidents and graph
    ctx = json.loads(llm.last_user.split("\n", 1)[1])
    assert f"m:{env['m1']}" in json.dumps(ctx["metrics"]) and f"l:{env['l1']}" in json.dumps(ctx["logs"])
    assert len(ctx["similar_incidents"]) == 1 and ctx["dependency_graph"]["edges"]
    assert f"m:{env['old']}" not in json.dumps(ctx["metrics"])


async def test_malformed_then_valid_retry(env):
    llm = MockLLM("not json", llm_report([f"m:{env['m1']}"]))
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert llm.calls == 2 and res.source == "llm"


async def test_malformed_twice_falls_back_to_rule_based(env):
    llm = MockLLM("nope", '{"root_cause": 1}')
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert llm.calls == 2 and res.source == "rule_based"
    assert res.report.category.value == "cpu_saturation"
    assert res.report.evidence and all(e.startswith(("m:", "l:", "e:")) for e in res.report.evidence)
    assert stored(env)[0]["source"] == "rule_based"


async def test_hallucinated_evidence_removed_and_confidence_lowered(env):
    llm = MockLLM(llm_report([f"m:{env['m1']}", "m:99999", f"m:{env['old']}", "l:424242"], confidence=0.8))
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert res.source == "llm"
    assert res.report.evidence == [f"m:{env['m1']}"]
    assert res.report.confidence == pytest.approx(0.8 * 1 / 4)


async def test_no_verifiable_evidence_uses_rule_based(env):
    llm = MockLLM(llm_report(["m:99999", "e:5"]))
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert res.source == "rule_based" and res.model is None
    assert "m:99999" not in res.report.evidence


@pytest.mark.parametrize("exc", [LLMUnavailable("down"), TimeoutError()])
async def test_llm_unavailable_uses_rule_based(env, exc):
    llm = MockLLM(exc)
    res = await make(env, llm).investigate({"id": env["iid"]})
    assert res.source == "rule_based" and llm.calls == 1
    assert env["db"].get("incidents", env["iid"])["state"] == "investigating"


async def test_llm_disabled_skips_call(env):
    llm = MockLLM(llm_report([]))
    llm.available = False
    res = await make(env, llm).investigate(env["iid"])
    assert res.source == "rule_based" and llm.calls == 0


def _error_incident(db, now):
    iid = db.insert("incidents", {"state": "open", "severity": 50, "created_ts": now - 30})
    db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "error_rate",
                         "observed": 0.8, "baseline": 0.0, "method": "threshold", "state": "active",
                         "first_ts": now - 10, "last_ts": now - 8})
    return iid


async def test_rule_based_bad_deployment_after_deploy_event_but_not_after_restore(env):
    db, now = env["db"], time.time()
    llm = MockLLM(llm_report([]))
    llm.available = False
    db.insert("deployments", {"service": "orders-api", "image_tag": "faulty", "previous_tag": "latest",
                              "ts": now - 20, "kind": "deploy"})
    res = await make(env, llm).investigate(_error_incident(db, now))
    assert res.report.category.value == "bad_deployment"
    assert res.report.recommended_action_type.value == "rollback"

    # multi-service fan-out: the gateway Diagnosis_Agent only sees gateway alerts (live incident #43)
    gw = {"service": "gateway", "metric": "error_rate", "observed": 0.8, "baseline": 0.0,
          "method": "rule", "state": "active", "first_ts": now - 10, "last_ts": now - 8}
    env_gw = dict(env, graph=DependencyGraph.from_config({"services": {
        "gateway": {"depends_on": ["orders-api"]}, "orders-api": {"depends_on": ["postgres"]}, "postgres": {}}}))
    res_gw = await make(env_gw, llm).investigate({"alerts": [gw]})
    assert (res_gw.report.category.value, res_gw.report.affected_service) == ("bad_deployment", "orders-api")

    db2 = Database(":memory:")
    db2.record_deployment_event("orders-api", "latest", "faulty", "restore", now - 20)
    env2 = dict(env, db=db2, audit=AuditLog(db2), kb=KnowledgeBase(db2))
    res2 = await make(env2, llm).investigate(_error_incident(db2, now))
    assert res2.report.category.value != "bad_deployment"

    # LLM context: the deploy is marked live; once a restore follows, only the restore is live
    on = MockLLM(llm_report([]))
    db.record_deployment_event("orders-api", "latest", "faulty", "restore", now - 15)
    await make(env, on).investigate(_error_incident(db, now))
    evs = [e for e in json.loads(on.last_user.split("\n", 1)[1])["events"] if e["type"] == "deployment"]
    assert [(json.loads(e["detail"])["kind"], e["live"]) for e in evs] == [("restore", True), ("deploy", False)]
    db2.close()


# -- pure verification ------------------------------------------------------

def _report(evidence, conf):
    return RootCauseReport(root_cause="x", category="unknown", affected_service="s",
                           confidence=conf, evidence=evidence, recommended_action_type="restart")


@given(st.sets(st.integers(1, 30), max_size=10), st.sets(st.integers(1, 30), max_size=10),
       st.floats(0, 1))
def test_verify_evidence_property(cited, existing, conf):
    ids = [f"m:{i}" for i in sorted(cited)]
    out = verify_evidence(_report(ids, conf), lambda e: 1.0 if int(e[2:]) in existing else None)
    kept = [i for i in ids if int(i[2:]) in existing]
    if not kept:
        assert out is None
    else:
        assert out.evidence == kept and out.confidence <= conf
        assert out.confidence == pytest.approx(conf * len(kept) / len(ids))


def test_verify_evidence_window():
    out = verify_evidence(_report(["m:1", "m:2"], 0.9), lambda e: {"m:1": 5.0, "m:2": 50.0}[e], 10.0, 100.0)
    assert out.evidence == ["m:2"] and out.confidence == pytest.approx(0.45)


def test_series_summary_separates_blip_from_sustained_fault():
    from sentinel.investigator import _series_summary

    blip = [8.0] * 22 + [93.0, 93.0]
    sustained = [8.0] * 18 + [97.0] * 6
    flat = [8.0, 8.5, 7.9, 8.1] * 5
    assert _series_summary(blip)["newest_samples_deviating"] == 2
    assert _series_summary(sustained)["newest_samples_deviating"] == 6
    assert _series_summary(flat)["newest_samples_deviating"] == 0
    assert _series_summary([1.0, 2.0]) == {}
