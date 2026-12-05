import pytest
from hypothesis import HealthCheck, given, settings, strategies as st

from sentinel import audit as A
from sentinel import reports as R
from sentinel.db import Database
from sentinel.report import RootCauseReport


@pytest.fixture()
def db(tmp_path):
    d = Database(tmp_path / "t.db")
    yield d
    d.close()


RC = RootCauseReport(root_cause="cpu hog | on gateway", category="cpu_saturation",
                     affected_service="gateway", confidence=0.8, evidence=["m:1", "l:2"],
                     recommended_action_type="restart")


def make_incident(db, state="resolved", created=100.0, resolved=None, **kw):
    resolved = resolved if resolved is not None else (created + 60 if state == "resolved" else None)
    return db.insert("incidents", {
        "state": state, "created_ts": created, "resolved_ts": resolved,
        "ttr_seconds": (resolved - created) if resolved is not None else None, **kw})


def populate(db, iid, with_approval=False):
    db.insert("alerts", {"incident_id": iid, "service": "gateway", "metric": "cpu", "observed": 95.0,
                         "baseline": 20.0, "method": "zscore", "state": "active",
                         "first_ts": 90.0, "last_ts": 95.0})
    db.insert("reports", {"incident_id": iid, "source": "llm", "model": "m",
                          "json": RC.model_dump_json(), "created_ts": 105.0})
    aid = db.insert("actions", {"incident_id": iid, "type": "restart", "target": "gateway",
                                "reason": "cpu", "status": "succeeded", "attempt": 1,
                                "created_ts": 110.0})
    if with_approval:
        db.insert("approvals", {"action_id": aid, "status": "approved", "operator": "op1",
                                "decided_ts": 108.0})
    db.append_audit(A.VERIFICATION, {"passed": True, "cpu": 12.0}, iid, ts=150.0)
    db.append_audit(A.STATE_CHANGE, {"to": "investigating"}, iid, ts=101.0)


def test_timeline_ordering_and_sources(db):
    iid = make_incident(db)
    populate(db, iid, with_approval=True)
    tl = R.build_timeline(db, iid)
    ts = [t.ts for t in tl]
    assert ts == sorted(ts)
    kinds = {t.kind for t in tl}
    assert {"incident", "audit", "alert", "root_cause", "action", "approval", "verification"} <= kinds
    assert tl[0].ts == 90.0 and tl[0].kind == "alert"
    assert tl[-1].kind == "verification"


def test_timeline_is_stable_for_equal_timestamps(db):
    iid = make_incident(db, created=10.0)
    for i in range(3):
        db.append_audit(A.AGENT_MESSAGE, {"n": i}, iid, ts=10.0)
    tl = [t for t in R.build_timeline(db, iid) if t.kind == "audit"]
    assert [t.detail for t in tl] == ["n=0", "n=1", "n=2"]


def test_in_progress_marking(db):
    for state in ("detected", "open", "investigating", "remediating", "verifying"):
        iid = make_incident(db, state=state)
        rep = R.build_report(db, iid)
        assert rep.status == "in_progress"
        assert rep.time_to_recovery is None
        assert "IN PROGRESS" in R.render_markdown(rep)
    for state in ("resolved", "escalated"):
        rep = R.build_report(db, make_incident(db, state=state))
        assert rep.status == state
        assert "IN PROGRESS" not in R.render_markdown(rep)


def test_report_contents(db):
    iid = make_incident(db)
    populate(db, iid, with_approval=True)
    rep = R.build_report(db, iid)
    assert rep.root_cause == RC
    assert rep.time_to_detect == 10.0
    assert rep.time_to_recovery == 60.0
    assert rep.verification.passed is True
    assert rep.actions[0].approval_status == "approved"
    md = R.render_markdown(rep)
    for needle in ("## Summary", "## Root cause", "m:1", "## Actions", "restart", "## Timeline"):
        assert needle in md


def test_json_round_trip(db):
    iid = make_incident(db)
    populate(db, iid, with_approval=True)
    rep = R.build_report(db, iid)
    assert R.from_json(R.to_json(rep)) == rep
    empty = R.build_report(db, make_incident(db, state="open"))
    assert R.from_json(R.to_json(empty)) == empty


def test_unknown_incident(db):
    with pytest.raises(R.IncidentNotFound):
        R.build_report(db, 999)


def test_summary_math(db):
    # A: autonomous resolved, ttd 10, ttr 60
    a = make_incident(db, created=100.0, resolved=160.0)
    populate(db, a)
    # B: resolved but needed approval, ttd 20, ttr 120
    b = make_incident(db, created=200.0, resolved=320.0)
    db.insert("alerts", {"incident_id": b, "service": "s", "metric": "m", "observed": 1.0,
                         "state": "active", "first_ts": 180.0, "last_ts": 190.0})
    act = db.insert("actions", {"incident_id": b, "type": "rollback", "target": "s",
                                "status": "succeeded", "created_ts": 210.0})
    db.insert("approvals", {"action_id": act, "status": "approved", "operator": "o"})
    # C: escalated
    c = make_incident(db, state="escalated", created=400.0)
    db.append_audit(A.ESCALATION, {"why": "x"}, c, ts=450.0)
    # D: open
    make_incident(db, state="open", created=500.0)

    s = R.summary(db)
    assert s.total == 4
    assert s.counts_by_state == {"resolved": 2, "escalated": 1, "open": 1}
    assert s.mean_time_to_detect == pytest.approx(15.0)
    assert s.mean_time_to_recovery == pytest.approx(90.0)
    assert s.autonomous_resolution_rate == pytest.approx(1 / 3)


def test_summary_empty(db):
    s = R.summary(db)
    assert s.total == 0 and s.mean_time_to_detect is None and s.mean_time_to_recovery is None
    assert s.autonomous_resolution_rate == 0.0


_text = st.text(max_size=30)
_ts = st.floats(min_value=0, max_value=1e9, allow_nan=False, allow_infinity=False)


@settings(max_examples=50, suppress_health_check=[HealthCheck.function_scoped_fixture], deadline=None)
@given(entries=st.lists(st.builds(R.TimelineEntry, ts=_ts, kind=_text, title=_text, detail=_text), max_size=8),
       ttd=st.none() | _ts, ttr=st.none() | _ts, summary_text=_text,
       conf=st.floats(min_value=0, max_value=1, allow_nan=False))
def test_property_report_round_trip(entries, ttd, ttr, summary_text, conf):
    """**Validates: Requirements 19.7**"""
    rc = RC.model_copy(update={"confidence": conf})
    rep = R.IncidentReport(incident_id=1, state="resolved", status="resolved", summary=summary_text,
                           timeline=entries, root_cause=rc, time_to_detect=ttd, time_to_recovery=ttr)
    assert R.from_json(R.to_json(rep)) == rep
