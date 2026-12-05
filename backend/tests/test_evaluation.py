import pytest
from hypothesis import given, settings, strategies as st

from sentinel import evaluation as ev
from sentinel.db import Database
from sentinel.evaluation import (
    SCENARIO, RunResult, ScriptedLLM, action_correctness, build_incident, collect_live_outcome,
    evidence_validity_rate, live_result, mean_latency, render_report, root_cause_accuracy)
from sentinel.faults import SCENARIOS as FAULT_SCENARIOS

ACCEPT = frozenset({("restart", "orders-api"), ("scale", "orders-api")})


def rr(svc_ok: bool, cat_ok: bool, act_ok: bool, cited=0, valid=0, lat=0.0) -> RunResult:
    return RunResult(
        "cpu_hog", "llm", 1, "orders-api", "cpu_saturation", ACCEPT,
        reported_service="orders-api" if svc_ok else "gateway",
        reported_category="cpu_saturation" if cat_ok else "latency",
        action_type="restart" if act_ok else "rollback", action_target="orders-api",
        evidence_cited=cited, evidence_valid=valid, latency_s=lat)


# -- scoring -------------------------------------------------------------

def test_scoring_examples():
    rs = [rr(True, True, True), rr(True, False, True), rr(False, True, False), rr(True, True, False)]
    assert root_cause_accuracy(rs) == 0.5          # service AND category must match
    assert action_correctness(rs) == 0.5
    assert root_cause_accuracy([]) == 0.0 and action_correctness([]) == 0.0


def test_action_target_must_match():
    r = rr(True, True, True)
    r.action_target = "gateway"
    assert action_correctness([r]) == 0.0


def test_evidence_validity_and_latency():
    rs = [rr(True, True, True, cited=4, valid=3, lat=1.0), rr(True, True, True, cited=0, valid=0, lat=3.0)]
    assert evidence_validity_rate(rs) == 0.75
    assert evidence_validity_rate([rr(True, True, True)]) == 0.0
    assert mean_latency(rs) == 2.0 and mean_latency([]) == 0.0


@settings(max_examples=100)
@given(st.lists(st.tuples(st.booleans(), st.booleans(), st.booleans()), max_size=40))
def test_property_evaluation_scoring(flags):
    """Feature: project-sentinel, Property 27: Evaluation scoring.

    **Validates: Requirements 9.11, 9.12**
    """
    rs = [rr(s, c, a) for s, c, a in flags]
    acc, act = root_cause_accuracy(rs), action_correctness(rs)
    assert 0.0 <= acc <= 1.0 and 0.0 <= act <= 1.0
    n = len(flags)
    assert acc == (sum(1 for s, c, _ in flags if s and c) / n if n else 0.0)
    assert act == (sum(1 for *_, a in flags if a) / n if n else 0.0)


# -- scenario table ------------------------------------------------------------

def test_scenario_table_covers_every_fault_scenario():
    assert set(SCENARIO) == set(FAULT_SCENARIOS)
    graph = ev._graph()
    cats = {"cpu_saturation", "memory_exhaustion", "latency", "crash", "dependency_failure", "bad_deployment"}
    for name, s in SCENARIO.items():
        assert s.name == name and s.category in cats and s.service in graph.nodes
        assert s.acceptable_actions
        for atype, target in s.acceptable_actions:
            assert atype in ("restart", "scale", "rollback", "isolate") and target in graph.nodes
    assert ("rollback", "orders-api") in SCENARIO["bad_deployment"].acceptable_actions
    assert SCENARIO["database_failure"].service == "postgres"


@pytest.mark.parametrize("name", list(SCENARIO))
def test_build_incident_is_deterministic_and_complete(name):
    snaps = []
    for _ in range(2):
        db = Database(":memory:")
        iid = build_incident(db, SCENARIO[name], seed=7, noise=0.3, now=1_000_000.0)
        snaps.append((db.query("SELECT ts, service, metric, value FROM metric_samples"),
                      db.query("SELECT ts, service, severity, message FROM log_lines"),
                      db.query("SELECT service, metric, observed FROM alerts WHERE incident_id=?", (iid,))))
        assert db.query("SELECT id FROM events") and snaps[-1][1] and snaps[-1][2]
        db.close()
    assert snaps[0] == snaps[1]


# -- runs with the scripted client ---------------------------------------------------

async def test_mocked_llm_run_scores_both_paths():
    llm = ScriptedLLM()
    res = await ev.run_synthetic(runs=2, seed=3, noise=0.0, llm=llm, delay=0.0,
                                 scenarios=["cpu_hog", "database_failure", "bad_deployment"])
    assert len(res) == 12
    rule = [r for r in res if r.path == "rule_based"]
    via = [r for r in res if r.path == "llm"]
    assert all(r.error is None for r in res)
    assert root_cause_accuracy(rule) == 1.0 and action_correctness(rule) == 1.0   # no noise: rules are exact
    assert root_cause_accuracy(via) == 1.0 and action_correctness(via) == 1.0
    assert all(r.report_source == "rule_based" for r in rule)
    assert all(r.report_source == "llm" and r.plan_source == "llm" for r in via)
    assert 0.0 < evidence_validity_rate(via) < 1.0          # scripted client invents one id every 3rd call
    assert evidence_validity_rate(rule) == 1.0
    text = render_report(res, {"mode": "synthetic", "llm": "scripted mock", "generated": "now"},
                         history="kept note")
    assert "Root-cause accuracy" in text and "cpu_hog" in text and "kept note" in text
    assert "scripted stand-in" in text


async def test_report_history_is_preserved(tmp_path):
    out = tmp_path / "r.md"
    out.write_text(f"x\n{ev.HISTORY_START}\nbefore/after notes\n{ev.HISTORY_END}\n", encoding="utf-8")
    rc = await ev.amain(["--runs", "1", "--mock-llm", "--out", str(out), "--scenarios", "crash"])
    assert rc == 0
    assert "before/after notes" in out.read_text(encoding="utf-8")


# -- live outcome extraction ------------------------------------------------

def test_collect_live_outcome_and_result():
    db = Database(":memory:")
    assert collect_live_outcome(db, 100.0) is None
    iid = db.insert("incidents", {"state": "resolved", "created_ts": 112.0, "resolved_ts": 160.0})
    db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "cpu_percent", "observed": 99.0,
                         "state": "cleared", "first_ts": 110.0, "last_ts": 150.0})
    db.insert("reports", {"incident_id": iid, "source": "llm", "created_ts": 125.0, "json": (
        '{"root_cause": "x", "category": "cpu_saturation", "affected_service": "orders-api", '
        '"confidence": 0.9, "evidence": ["m:1"], "recommended_action_type": "restart"}')})
    db.insert("actions", {"incident_id": iid, "type": "restart", "target": "orders-api", "status": "executed",
                          "created_ts": 130.0})
    out = collect_live_outcome(db, 100.0)
    assert out["done"] and out["state"] == "resolved"
    r = live_result(SCENARIO["cpu_hog"], 1, 100.0, out)
    assert r.stage_times == {"detect": 10.0, "diagnose": 25.0, "act": 30.0, "verify": 60.0}
    assert r.root_cause_match and r.action_match and r.error is None
    assert live_result(SCENARIO["cpu_hog"], 2, 100.0, None).error
    db.close()
