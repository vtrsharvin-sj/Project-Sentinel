"""Incident proof builder and endpoint (Requirements 7.5, 19.1, 19.3)."""
import pytest

from sentinel import audit as A
from sentinel import proof as P
from sentinel import reports as R
from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.report import RootCauseReport

from .test_api import ALICE, add_incident, build


@pytest.fixture()
def db():
    d = Database(":memory:")
    yield d
    d.close()


def story(db, *, sensitive=False, approval=True, verified=True, state="resolved"):
    """A complete incident: fault -> alert -> report -> plan -> action -> verification."""
    audit = AuditLog(db)
    created = 1000.0
    m1 = db.insert("metric_samples", {"ts": 990.0, "service": "orders-api", "metric": "error_rate", "value": 0.79})
    l1 = db.insert("log_lines", {"ts": 995.0, "service": "orders-api", "severity": "error",
                                 "message": "upstream timeout after 3000ms"})
    e1 = db.insert("events", {"ts": 980.0, "service": "orders-api", "type": "deployment", "detail": "tag bad"})
    atype = "rollback" if sensitive else "restart"
    rc = RootCauseReport(root_cause="bad deploy of orders-api", category="bad_deployment",
                         affected_service="orders-api", confidence=0.9,
                         evidence=[f"m:{m1}", f"l:{l1}", f"e:{e1}", "m:99999"], recommended_action_type=atype)
    iid = db.insert("incidents", {"state": state, "severity": 80, "root_candidate": "orders-api",
                                  "created_ts": created, "resolved_ts": 1038.0 if state == "resolved" else None,
                                  "ttr_seconds": 38.0 if state == "resolved" else None})
    db.insert("alerts", {"incident_id": iid, "service": "orders-api", "metric": "error_rate", "observed": 0.79,
                         "baseline": 0.01, "method": "zscore", "state": "active", "first_ts": 985.0, "last_ts": 1000.0})
    db.insert("reports", {"incident_id": iid, "source": "llm", "model": "m1", "json": rc.model_dump_json(),
                          "created_ts": 1008.0})
    aid = db.insert("actions", {"incident_id": iid, "type": atype, "target": "orders-api", "reason": "bad deploy",
                                "status": "executed", "attempt": 1, "created_ts": 1015.0})
    if approval:
        db.insert("approvals", {"action_id": aid, "status": "approved", "operator": "alice", "decided_ts": 1012.0})
    for ts, i in ((980.0, 0), (1000.0, 1), (1020.0, 2), (1040.0, 3), (1100.0, 4)):
        db.insert("metric_samples", {"ts": ts, "service": "orders-api", "metric": "error_rate", "value": [0.0, 0.8, 0.8, 0.0, 0.0][i]})
    db.insert("metric_samples", {"ts": 1030.0, "service": "other", "metric": "error_rate", "value": 5.0})
    db.insert("knowledge", {"incident_id": iid, "service": "orders-api", "category": "bad_deployment",
                            "signature": "[]", "root_cause": "bad deploy", "action": atype,
                            "outcome": "resolved", "ttr_seconds": 38.0})
    db.append_audit(A.FAULT_INJECTED, {"scenario": "bad_deployment", "target": "orders-api"}, None, ts=984.0)
    db.append_audit(A.PLANNER_DECISION, {"action_type": atype, "target": "orders-api", "reason": "bad deploy",
                                         "source": "llm", "outcome": "planned",
                                         "notes": ["proposal rejected: scale not allowed for orders-api"]}, iid, ts=1010.0)
    db.append_audit(A.ACTION_EXECUTED, {"action_id": aid, "type": atype, "target": "orders-api",
                                        "status": "executed", "detail": "rolled back"}, iid, ts=1020.0)
    if verified:
        db.append_audit(A.VERIFICATION, {"passed": True, "observed": {"error_rate": 0.0}, "health_ok": True,
                                         "remaining_alerts": 0, "detail": "error_rate back to normal"}, iid, ts=1037.0)
    return iid, audit


def build_doc(db, audit, iid, **kw):
    return P.build_proof(db, audit, iid, manual_baseline_seconds=900, now=2000.0, **kw)


def test_complete_story_has_every_section(db):
    iid, audit = story(db, sensitive=True)
    d = build_doc(db, audit, iid)
    assert d["complete"] is True and d["status"] == "resolved"
    assert d["headline"] == "orders-api recovered in 38 s - fixed after operator approval"
    t = d["trigger"]
    assert t["kind"] == "fault" and t["fault"]["scenario"] == "bad_deployment"
    assert "0.79" in t["text"] and t["onset_ts"] == 984.0
    kinds = [e["kind"] for e in d["evidence"]]
    assert kinds == ["metric", "log", "event", "metric"]
    assert d["evidence"][0]["highlight"] == "0.79" and d["evidence"][0]["found"]
    assert d["evidence"][1]["highlight"] == "3000ms"
    assert d["evidence"][3]["found"] is False  # dangling citation is reported, not raised
    dec = d["decision"]
    assert dec["source"] == "llm" and dec["model"] == "m1" and dec["confidence"] == 0.9
    assert dec["rejected_alternatives"][0]["text"].startswith("proposal rejected")
    assert dec["why_this_action"] == "bad deploy"
    act = d["action"]
    assert act["type"] == "rollback" and act["applied"] and act["ts"] == 1020.0 and act["by"] == "alice"
    v = d["verification"]
    assert v["passed"] is True and v["observed"] == {"error_rate": 0.0} and v["remaining_alerts"] == 0
    tm = d["timings"]
    assert tm["detect_s"] == 15.0 and tm["diagnose_s"] == 8.0 and tm["act_s"] == 12.0
    assert tm["recover_s"] == 18.0 and tm["total_s"] == 38.0 and tm["saved_s"] == 862.0
    assert d["learned"]["knowledge"]["outcome"] == "resolved"


def test_safeguards_checklist(db):
    iid, audit = story(db, sensitive=True)
    checks = {c["id"]: c for c in build_doc(db, audit, iid)["safeguards"]}
    assert [checks[k]["status"] for k in ("label", "allowlist", "approval", "rate_limit", "cool_down", "dry_run")] == ["pass"] * 6
    assert "alice" in checks["approval"]["detail"]
    iid2, audit2 = story(db, sensitive=False, approval=False)
    c2 = {c["id"]: c for c in build_doc(db, audit2, iid2)["safeguards"]}
    assert c2["approval"]["status"] == "pass" and c2["approval"]["detail"].startswith("not needed")


def test_refusal_and_deferral_show_up(db):
    iid, audit = story(db)
    audit.append(A.ACTION_REFUSED, incident_id=iid, payload={"reason": "target 'x' is not labelled sentinel.managed=true"})
    audit.append(A.ACTION_DEFERRED, incident_id=iid, payload={"reason": "rate limit reached", "retry_after": 3})
    checks = {c["id"]: c for c in build_doc(db, audit, iid)["safeguards"]}
    assert checks["label"]["status"] == "fail"
    assert "waited 1x" in checks["rate_limit"]["detail"]


def test_chart_window_markers_and_service_filter(db):
    iid, audit = story(db)
    c = build_doc(db, audit, iid)["chart"]
    assert c["service"] == "orders-api" and c["series"][0]["metric"] == "error_rate"
    values = [s["value"] for s in c["series"][0]["samples"]]
    assert 5.0 not in values  # other service excluded
    assert c["markers"] == {"detected": 1000.0, "action_applied": 1020.0, "recovered": 1038.0}
    assert c["downtime"] == {"start": 984.0, "end": 1038.0}
    assert c["start"] < 984.0 and c["end"] > 1038.0


def test_downsampling_is_bounded_and_deterministic():
    pts = [{"ts": float(i), "value": float(i)} for i in range(1000)]
    a, b = P._downsample(pts), P._downsample(pts)
    assert a == b and len(a) == P.MAX_POINTS and a[0] == pts[0] and a[-1] == pts[-1]


def test_in_progress_incident_is_graceful(db):
    iid = db.insert("incidents", {"state": "investigating", "severity": 10, "created_ts": 1000.0})
    d = build_doc(db, AuditLog(db), iid)
    assert d["status"] == "in_progress" and d["complete"] is False
    assert d["decision"]["root_cause"] is None and d["action"] is None and d["verification"] is None
    assert d["evidence"] == [] and d["chart"]["series"] == [] and d["timings"]["total_s"] is None
    assert "in progress" in d["headline"]
    assert all(c["status"] == "pending" for c in d["safeguards"] if c["id"] != "dry_run")
    assert "IN PROGRESS" in P.render_proof_markdown(d)


def test_escalated_incident_keeps_partial_story(db):
    iid, audit = story(db, state="escalated", verified=False)
    d = build_doc(db, audit, iid)
    assert d["status"] == "escalated" and d["complete"] is False
    assert "handed to a human" in d["headline"] and d["timings"]["saved_s"] is None
    assert d["verification"] is None


def test_unknown_incident_raises(db):
    with pytest.raises(R.IncidentNotFound):
        build_doc(db, AuditLog(db), 404)


def test_markdown_contains_the_whole_story(db):
    iid, audit = story(db, sensitive=True)
    md = P.render_proof_markdown(build_doc(db, audit, iid))
    for needle in ("# Incident proof: orders-api recovered in 38 s", "## 1. Trigger", "**0.79**", "## 3. Decision",
                   "[x] **Operator approval**", "rollback on orders-api", "## 7. Verification", "14.4 min", "## 9."):
        assert needle in md
    assert md == P.render_proof_markdown(build_doc(db, audit, iid))  # deterministic


def test_proof_endpoint_json_markdown_and_404():
    e = build()
    try:
        iid = add_incident(e.db, "resolved")
        r = e.client.get(f"/api/incidents/{iid}/proof", headers=ALICE)
        assert r.status_code == 200
        body = r.json()
        assert body["incident_id"] == iid and body["status"] == "resolved"
        assert body["decision"]["source"] == "rule_based" and body["timings"]["manual_baseline_s"] == 900
        md = e.client.get(f"/api/incidents/{iid}/proof?format=md", headers=ALICE)
        assert md.status_code == 200 and md.text.startswith("# Incident proof:")
        assert e.client.get("/api/incidents/9999/proof", headers=ALICE).status_code == 404
        assert e.client.get(f"/api/incidents/{iid}/proof?format=xml", headers=ALICE).status_code == 422
        open_id = add_incident(e.db, "investigating", report=False)
        assert e.client.get(f"/api/incidents/{open_id}/proof", headers=ALICE).json()["complete"] is False
    finally:
        e.db.close()
