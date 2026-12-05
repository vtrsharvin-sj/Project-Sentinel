import asyncio
from types import SimpleNamespace

import pytest

from sentinel import audit as A
from sentinel import demo as D
from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database


# ----------------------------------------------------------------------------- pure helpers
def ev(ts, type, **payload):
    return {"ts": ts, "type": type, "payload": payload or None}


FULL = [
    ev(104, D.INCIDENT_CREATED),
    ev(106, A.AGENT_MESSAGE, event="report_accepted", source="llm"),
    ev(107, A.PLANNER_DECISION),
    ev(109, A.ACTION_EXECUTED),
    ev(115, A.STATE_CHANGE, to="resolved", reason="verification passed"),
    ev(116, D.KNOWLEDGE_STORED),
]


def test_stage_timings_math():
    t = D.compute_stage_timings(FULL, 100)
    assert t["stages"] == {"detect": 4, "diagnose": 2, "decide": 1, "act": 2, "verify": 6, "record": 1}
    assert t["marks"]["record"] == 16
    assert t["total"] == 16
    assert sum(t["stages"].values()) == t["total"]


def test_record_stage_uses_record_stored_audit_event():
    evs = [e for e in FULL if e["type"] != D.KNOWLEDGE_STORED] + [ev(118, A.RECORD_STORED)]
    t = D.compute_stage_timings(evs, 100)
    assert t["stages"]["record"] == 3 and t["total"] == 18


def test_stage_timings_partial_and_unordered_input():
    t = D.compute_stage_timings(list(reversed(FULL[:3])), 100)
    assert t["stages"]["act"] is None and t["stages"]["record"] is None
    assert t["total"] == 7
    assert D.compute_stage_timings([], 100) == {
        "stages": {s: None for s in D.STAGES}, "marks": {s: None for s in D.STAGES}, "total": None}


def test_stage_never_negative():
    evs = [ev(100, D.INCIDENT_CREATED), ev(99, A.ACTION_EXECUTED)]
    assert D.compute_stage_timings(evs, 100)["stages"]["act"] == 0


def test_compare_to_baseline():
    c = D.compare_to_baseline(30, 900)
    assert c["saved_seconds"] == 870 and c["percent_faster"] == 96.7 and c["faster"] is True
    assert D.compare_to_baseline(None, 900)["saved_seconds"] is None
    assert D.compare_to_baseline(1000, 900)["faster"] is False


# ----------------------------------------------------------------------------- simulation
class Sim:
    """Fake clock/sleep that fires scripted callbacks, writing into a real in-memory database."""

    def __init__(self):
        self.now = 1000.0
        self.db = Database(":memory:")
        self.audit = AuditLog(self.db)
        self.todo = []  # (time, fn)

    def at(self, dt, fn):
        self.todo.append((self.now + dt, fn))

    def clock(self):
        return self.now

    async def sleep(self, dt):
        self.now += dt
        for item in [i for i in self.todo if i[0] <= self.now]:
            self.todo.remove(item)
            item[1](item[0])

    def log(self, t, type, iid, **payload):
        self.db.append_audit(type, payload or None, iid, None, t)


class FakeFaults:
    def __init__(self, sim, script):
        self.sim, self.script, self.calls = sim, script, []

    async def reset(self, operator=None):
        self.calls.append("reset")
        return {}

    async def inject(self, scenario, target=None, params=None, operator=None):
        self.calls.append(f"inject:{scenario}")
        self.script(self.sim, scenario)
        return {"scenario": scenario}


class FakeLLM:
    def __init__(self):
        self.llm_enabled = True
        self.history = []

    def set_enabled(self, v):
        self.llm_enabled = bool(v)
        self.history.append(bool(v))


def happy_script(source="llm"):
    def script(sim, scenario):
        t0 = sim.now
        holder = {}

        def create(t):
            holder["id"] = sim.db.insert("incidents", {"state": "open", "created_ts": t})

        def diagnose(t):
            sim.log(t, A.AGENT_MESSAGE, holder["id"], event="report_accepted", source=source)

        def decide(t):
            sim.log(t, A.PLANNER_DECISION, holder["id"])

        def act(t):
            sim.log(t, A.ACTION_EXECUTED, holder["id"])

        def resolve(t):
            sim.db.update("incidents", holder["id"], {"state": "resolved", "resolved_ts": t})
            sim.log(t, A.STATE_CHANGE, holder["id"], to="resolved", reason="verification passed")

        for dt, fn in [(4, create), (6, diagnose), (7, decide), (9, act), (15, resolve)]:
            sim.todo.append((t0 + dt, fn))
    return script


def make_runner(sim, script, llm=None, approvals=None, **kw):
    settings = Settings(manual_baseline_seconds=900)
    faults = FakeFaults(sim, script)
    runner = D.DemoRunner(faults=faults, db=sim.db, audit=sim.audit, settings=settings, llm=llm,
                          approvals=approvals, clock=sim.clock, sleep=sim.sleep,
                          poll_interval=1.0, detect_timeout=30, incident_timeout=100,
                          approval_timeout=20, **kw)
    return runner, faults


def test_run_scenario_resolved_with_timings_and_comparison():
    sim = Sim()
    runner, faults = make_runner(sim, happy_script())
    res = asyncio.run(runner.run("cpu_hog"))
    assert faults.calls == ["reset", "inject:cpu_hog"]
    assert res["outcome"] == "resolved" and res["source"] == "llm"
    assert res["stages"]["detect"] == 4 and res["stages"]["diagnose"] == 2
    assert res["ttr"] == 15
    assert res["comparison"]["baseline_seconds"] == 900 and res["comparison"]["saved_seconds"] == 885
    st = runner.status()
    assert st["running"] is False and st["results"][-1]["scenario"] == "cpu_hog"
    assert st["sequence"] == list(D.SEQUENCE)


def test_status_is_live_during_run():
    sim = Sim()
    runner, _ = make_runner(sim, happy_script())
    seen = []
    orig = sim.sleep

    async def spy(dt):
        seen.append(runner.status())
        await orig(dt)

    runner._sleep = spy
    asyncio.run(runner.run("memory_hog"))
    assert seen and all(s["running"] and s["scenario"] == "memory_hog" for s in seen)
    stages = [s["stage"] for s in seen]
    assert stages[0] == "detect" and "diagnose" in stages and "act" in stages
    assert any(s["elapsed"] >= 5 for s in seen)


def test_sequence_and_all():
    assert D.SEQUENCE == ("cpu_hog", "memory_hog", "database_failure", "bad_deployment", "rule_based")
    sim = Sim()
    runner, faults = make_runner(sim, happy_script())
    out = asyncio.run(runner.run("all"))
    assert [r["scenario"] for r in out["results"]] == list(D.SEQUENCE)
    assert [c for c in faults.calls if c.startswith("inject")] == [
        "inject:cpu_hog", "inject:memory_hog", "inject:database_failure",
        "inject:bad_deployment", "inject:cpu_hog"]


def test_unknown_scenario_raises_value_error():
    runner, _ = make_runner(Sim(), happy_script())
    with pytest.raises(ValueError):
        asyncio.run(runner.run("nope"))


def test_rule_based_disables_llm_and_restores_it():
    sim = Sim()
    llm = FakeLLM()
    state_during = []

    def script(s, scenario):
        state_during.append(llm.llm_enabled)
        happy_script("rule_based")(s, scenario)

    runner, _ = make_runner(sim, script, llm=llm)
    res = asyncio.run(runner.run("rule_based"))
    assert state_during == [False]
    assert llm.llm_enabled is True and llm.history == [False, True]
    assert res["source"] == "rule_based" and res["llm_enabled"] is False


def test_llm_restored_to_disabled_state_and_on_failure():
    sim = Sim()
    llm = FakeLLM()
    llm.llm_enabled = False

    def boom(s, scenario):
        raise RuntimeError("docker down")

    runner, _ = make_runner(sim, boom, llm=llm)
    with pytest.raises(RuntimeError):
        asyncio.run(runner.run("rule_based"))
    assert llm.llm_enabled is False
    assert runner.status()["running"] is False


def approval_script(sim, scenario):
    t0 = sim.now
    holder = {}

    def create(t):
        holder["id"] = sim.db.insert("incidents", {"state": "open", "created_ts": t})

    def pause(t):
        sim.db.update("incidents", holder["id"], {"state": "awaiting_approval"})
        sim.log(t, A.AGENT_MESSAGE, holder["id"], event="report_accepted", source="llm")
        sim.log(t, A.STATE_CHANGE, holder["id"], to="awaiting_approval")
        sim.approvals.pending = [SimpleNamespace(id=7, incident_id=holder["id"])]
        sim.holder = holder

    sim.todo += [(t0 + 3, create), (t0 + 5, pause)]


class FakeApprovals:
    def __init__(self, sim):
        self.sim, self.pending, self.approved = sim, [], []

    def list_pending(self):
        return list(self.pending)

    def approve(self, aid, operator):
        self.approved.append((aid, operator))
        self.pending = []
        iid = self.sim.holder["id"]
        t = self.sim.now
        self.sim.db.update("incidents", iid, {"state": "resolved"})
        self.sim.log(t, A.ACTION_EXECUTED, iid)
        self.sim.log(t + 1, A.STATE_CHANGE, iid, to="resolved", reason="verification passed")


def test_approval_scenario_pauses_without_auto_approve():
    sim = Sim()
    sim.approvals = FakeApprovals(sim)
    runner, _ = make_runner(sim, approval_script, approvals=sim.approvals)
    seen = []
    orig = sim.sleep

    async def spy(dt):
        seen.append(runner.status())
        await orig(dt)

    runner._sleep = spy
    res = asyncio.run(runner.run("bad_deployment"))
    assert res["outcome"] == "awaiting_approval" and res["needs_approval"] is True
    assert sim.approvals.approved == []
    assert any(s["awaiting_approval"] for s in seen)
    assert res["stages"]["decide"] is not None and res["stages"]["act"] is None


def test_approval_scenario_auto_approves_after_delay():
    sim = Sim()
    sim.approvals = FakeApprovals(sim)
    runner, _ = make_runner(sim, approval_script, approvals=sim.approvals, auto_approve_after=4)
    res = asyncio.run(runner.run("bad_deployment"))
    assert sim.approvals.approved == [(7, "demo-auto-approve")]
    assert res["outcome"] == "resolved" and res["ttr"] is not None


def test_no_incident_detected_times_out():
    sim = Sim()
    runner, _ = make_runner(sim, lambda s, n: None)
    res = asyncio.run(runner.run("cpu_hog"))
    assert res["outcome"] == "no_incident" and res["ttr"] is None


# ----------------------------------------------------------------------------- CLI
RESULT = {"scenario": "cpu_hog", "title": "CPU hog", "stages": D.compute_stage_timings(FULL, 100)["stages"],
          "marks": D.compute_stage_timings(FULL, 100)["marks"], "ttr": 16.0, "source": "llm",
          "outcome": "resolved", "comparison": D.compare_to_baseline(16, 900)}


def test_format_result_table():
    text = D.format_result(RESULT)
    for s in D.STAGES:
        assert s in text
    assert "16.0s" in text and "manual baseline: 900.0s" in text and "% faster" in text
    assert "Summary" in D.format_summary([RESULT])


def test_cli_in_process_prints_table_and_exit_code():
    sim = Sim()
    runner, _ = make_runner(sim, happy_script())
    lines = []
    code = D.main(["--scenario", "cpu_hog"], runner=runner, out=lines.append)
    assert code == 0
    assert any("detect" in l for l in lines)


def test_cli_rejects_unknown_scenario():
    lines = []
    assert D.main(["--scenario", "zzz"], out=lines.append) == 2


def test_cli_via_api_auto_approves_and_prints():
    calls = []

    class Resp:
        def __init__(self, code=200, data=None):
            self.status_code, self._d, self.text = code, data, ""

        def json(self):
            return self._d

    class Client:
        async def get(self, url, headers=None):
            calls.append(("GET", url))
            return Resp(data=[{"id": 3}])

        async def post(self, url, json=None, headers=None):
            calls.append(("POST", url))
            if url == "/api/demo/run":
                await asyncio.sleep(0.05)
                return Resp(data={"scenario": json["scenario"], "stages": {**RESULT, "scenario": json["scenario"]}})
            return Resp(data={})

    args = D.build_parser().parse_args(["--scenario", "bad_deployment", "--auto-approve",
                                        "--approve-after", "0", "--token", "t"])
    lines = []
    results = asyncio.run(D.run_via_api(args, lines.append, client=Client()))
    assert results[0]["scenario"] == "bad_deployment"
    assert ("POST", "/api/approvals/3/approve") in calls
    assert any("detect" in l for l in lines)


def test_run_waits_for_an_open_incident_to_finish_before_injecting():
    sim = Sim()
    old = sim.db.insert("incidents", {"state": "awaiting_approval", "created_ts": 900.0})
    sim.at(5, lambda t: sim.db.update("incidents", old, {"state": "escalated"}))
    runner, faults = make_runner(sim, happy_script())
    res = asyncio.run(runner.run("cpu_hog"))
    assert res["outcome"] == "resolved" and res["incident_id"] != old
    assert sim.now - 1000.0 >= 5  # injected only after the old incident closed


def test_run_waits_for_active_detector_alerts_but_not_burn_rate():
    sim = Sim()
    esc = sim.db.insert("incidents", {"state": "escalated", "created_ts": 900.0})
    stale = sim.db.insert("alerts", {"incident_id": esc, "service": "gateway", "metric": "error_rate",
                                     "observed": 1.0, "baseline": 0.05, "method": "rule",
                                     "state": "active", "first_ts": 900.0, "last_ts": 999.0})
    sim.db.insert("alerts", {"incident_id": None, "service": "gateway", "metric": "slo_availability",
                             "observed": 3.0, "baseline": 2.0, "method": "burn_rate",
                             "state": "active", "first_ts": 900.0, "last_ts": 999.0})
    sim.at(7, lambda t: sim.db.update("alerts", stale, {"state": "cleared"}))
    runner, _ = make_runner(sim, happy_script())
    res = asyncio.run(runner.run("cpu_hog"))
    assert res["outcome"] == "resolved"
    assert sim.now - 1000.0 >= 7


def test_crash_is_runnable_by_name_but_not_in_the_guided_sequence():
    assert "crash" in D.SCENARIO_SPECS and "crash" not in D.SEQUENCE
    assert D.SCENARIO_SPECS["crash"]["fault"] == "crash"


def test_latency_is_runnable_by_name_for_the_dashboard_quick_scenarios():
    assert "latency" in D.SCENARIO_SPECS and "latency" not in D.SEQUENCE
    assert D.SCENARIO_SPECS["latency"]["fault"] == "latency" and not D.SCENARIO_SPECS["latency"]["approval"]
    sim = Sim()
    runner, faults = make_runner(sim, happy_script())
    assert asyncio.run(runner.run("latency"))["scenario"] == "latency"
    assert [c for c in faults.calls if c.startswith("inject")] == ["inject:latency"]


def test_in_process_mode_rejects_rule_based_and_builds_a_runner(monkeypatch, tmp_path):
    sim = Sim()
    runner, _ = make_runner(sim, happy_script())
    closed = []
    monkeypatch.setattr(D, "build_inprocess_runner", lambda: (runner, lambda: closed.append(True)))
    runner.llm = type("L", (), {"has_credentials": True})()
    lines = []
    assert D.main(["--in-process", "--scenario", "rule_based"], out=lines.append) == 2
    assert "rule_based" in lines[0] and closed == [True]
    closed.clear()
    runner.llm = None
    monkeypatch.setattr(D, "build_inprocess_runner", lambda: (runner, lambda: closed.append(True)))
    lines = []
    assert D.main(["--in-process", "--scenario", "cpu_hog"], out=lines.append) == 0
    assert closed == [True] and any("detect" in l for l in lines)
