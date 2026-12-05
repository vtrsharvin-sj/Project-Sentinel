"""Pure helpers and the per-run driver of the recovery proof (task 19.1)."""
from __future__ import annotations

import json

from sentinel import proof_runner as pr
from sentinel.db import Database


def healthy_snapshot(**over):
    snap = {
        "containers": {n: {"running": True, "health": "healthy", "tag": "latest", "faulty_env": False,
                           "on_app_network": True} for n in pr.CORE_SERVICES},
        "replicas": [], "active_faults": {"orders-api": {}, "gateway": {}},
        "cpu_percent": 9.0, "memory_fraction": 0.2,
        "http": {"statuses": [200] * pr.PROBE_REQUESTS, "ready": 200, "p95_ms": 30.0},
    }
    snap.update(over)
    return snap


def test_healthy_snapshot_passes():
    v = pr.independent_verdict(healthy_snapshot())
    assert v["healthy"] and v["failed"] == []


def test_each_defect_is_reported():
    snap = healthy_snapshot(cpu_percent=100.0, replicas=["orders-api-2"],
                            active_faults={"orders-api": {"cpu_hog": 1}, "gateway": {}})
    snap["containers"]["postgres"]["running"] = False
    snap["containers"]["orders-api"]["tag"] = "faulty"
    snap["http"] = {"statuses": [200, 502, 200, 200, 200], "ready": 503, "p95_ms": 1.0}
    failed = pr.independent_verdict(snap)["failed"]
    for expected in ("postgres running", "orders-api on baseline image", "no scale-out replicas left",
                     "no active fault flag", "gateway /api/ready 200"):
        assert expected in failed
    assert any("cpu" in f for f in failed) and any("GET /api/orders" in f for f in failed)


def test_idle_fault_counters_of_zero_are_not_an_active_fault():
    """Regression: live /metrics reports zero counters when idle; that made every setup fail."""
    idle = {"cpu_hog": 0, "memory_hog_mb": 0, "latency_ms": 0}
    assert pr.independent_verdict(healthy_snapshot(active_faults={"orders-api": idle, "gateway": dict(idle)}))["healthy"]
    busy = dict(idle, latency_ms=800)
    v = pr.independent_verdict(healthy_snapshot(active_faults={"orders-api": busy, "gateway": dict(idle)}))
    assert "no active fault flag" in v["failed"]
    unreachable = {"orders-api": {"unreachable": True}, "gateway": dict(idle)}
    assert not pr.independent_verdict(healthy_snapshot(active_faults=unreachable))["healthy"]


def test_foreign_injections_flags_only_what_the_run_did_not_do():
    e = lambda scen, op="demo": {"operator": op, "payload": {"scenario": scen}}  # noqa: E731
    assert pr.foreign_injections([e("reset"), e("cpu_hog")]) == []
    # a dashboard demo meanwhile: its own reset and injection
    assert pr.foreign_injections([e("reset"), e("cpu_hog"), e("reset"), e("cpu_hog")]) == [
        "reset by demo", "cpu_hog by demo"]
    assert pr.foreign_injections([e("reset"), e("latency", "user_x"), e("cpu_hog")]) == ["cpu_hog by demo"]


def test_unknown_cpu_reading_is_not_treated_as_healthy():
    assert not pr.independent_verdict(healthy_snapshot(cpu_percent=None))["healthy"]


def test_cpu_percent_from_docker_stats():
    stats = {"cpu_stats": {"cpu_usage": {"total_usage": 300}, "system_cpu_usage": 2000, "online_cpus": 2},
             "precpu_stats": {"cpu_usage": {"total_usage": 100}, "system_cpu_usage": 1000}}
    assert pr.cpu_percent(stats) == 40.0
    assert pr.cpu_percent({}) is None
    stats["precpu_stats"]["system_cpu_usage"] = 2000
    assert pr.cpu_percent(stats) is None


def test_summarize_uses_nearest_rank_p90():
    s = pr.summarize([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])
    assert s == {"n": 10, "median": 55.0, "p90": 90.0, "min": 10.0, "max": 100.0}
    assert pr.summarize([])["median"] is None


def test_run_record_lists_executed_actions_in_order():
    rec = pr.run_record(
        scenario="cpu_hog", path="llm", label="t", index=1,
        result={"incident_id": 5, "outcome": "resolved", "source": "llm", "ttr": 50.0,
                "stages": {"detect": 2.0, "diagnose": 9.0, "decide": 0.4, "act": 0.1, "verify": 30.0, "record": 0.1}},
        actions=[{"type": "restart", "target": "orders-api", "status": "executed"},
                 {"type": "scale", "target": "orders-api", "status": "failed"}],
        plan_sources=["llm"], escalation_reason=None,
        independent={"healthy": True, "failed": []}, wall_seconds=51.0, setup_seconds=20.0,
        settle_seconds=0.0, started_at=1.0)
    assert rec["action"] == "restart orders-api" and rec["ttr_s"] == 50.0 and rec["verify_s"] == 30.0
    assert rec["independent_healthy"] is True
    json.dumps(rec)


# -- driver with fakes -------------------------------------------------------------------
class FakeFaults:
    def __init__(self): self.resets = 0

    async def reset(self, operator=None): self.resets += 1


class FakeAudit:
    def query(self, **_): return []


class FakeRunner:
    def __init__(self, db, result, delay=0.0):
        self.db, self.result, self.delay = db, result, delay
        self.faults, self.audit, self.approvals = FakeFaults(), FakeAudit(), None
        self.auto_approve_after = "unset"
        self.ran = []

    def _max_incident_id(self): return 0

    async def run(self, scenario):
        import asyncio
        self.ran.append((scenario, self.auto_approve_after))
        await asyncio.sleep(self.delay)
        return self.result


class FakeProber:
    def __init__(self, healthy=True): self.healthy = healthy

    async def verdict(self):
        return {"healthy": self.healthy, "failed": [] if self.healthy else ["orders-api healthy"],
                "snapshot": {}}

    async def live_demo_running(self):
        return False


def make_driver(result, *, healthy=True, delay=0.0, hard=5.0, quiet=0.2):
    db = Database(":memory:")
    out: list[str] = []

    async def fast_sleep(_): return None

    runner = FakeRunner(db, result, delay)
    d = pr.ProofDriver(runner, FakeProber(healthy), label="t", hard_timeout=hard, quiet_timeout=quiet,
                       settle_timeout=0.0, out=out.append, sleep=fast_sleep)
    return d, runner, out


async def test_run_once_records_result_and_only_approves_bad_deployment():
    res = {"incident_id": None, "outcome": "resolved", "source": "rule_based", "ttr": 40.0,
           "stages": {"detect": 1.0}}
    d, runner, _ = make_driver(res)
    rec = await d.run_once("cpu_hog", "rule", 1)
    assert rec["outcome"] == "resolved" and rec["independent_healthy"] is True
    assert runner.ran == [("cpu_hog", None)]
    await d.run_once("bad_deployment", "rule", 2)
    assert runner.ran[-1] == ("bad_deployment", 5.0)


async def test_hard_timeout_is_recorded_not_raised():
    d, _, _ = make_driver({"outcome": "resolved"}, delay=1.0, hard=0.05)
    rec = await d.run_once("crash", "llm", 1)
    assert rec["outcome"] == "hard_timeout" and "hard timeout" in rec["error"]


async def test_unhealthy_end_state_is_not_hidden_by_a_resolved_incident():
    d, _, _ = make_driver({"outcome": "resolved", "ttr": 30.0}, healthy=False)
    # the quiet check also needs a healthy stack, so the run is a setup failure here
    rec = await d.run_once("cpu_hog", "llm", 1)
    assert rec["outcome"] == "setup_failed" and rec["independent_healthy"] is False


async def test_open_incident_blocks_the_run_and_stops_the_batch():
    d, runner, out = make_driver({"outcome": "resolved"})
    runner.db.insert("incidents", {"state": "investigating", "created_ts": 1.0})
    recs = await d.run_many("cpu_hog", "llm", 3)
    assert len(recs) == 1 and recs[0]["outcome"] == "setup_failed" and runner.ran == []
    assert out[0].startswith(pr.RESULT_PREFIX)
