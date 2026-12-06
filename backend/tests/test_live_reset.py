"""Tests for the live reset (scripts/reset_live.sh): quiet baseline through the backend's own paths."""
from types import SimpleNamespace

import pytest

from sentinel import audit as audit_events
from sentinel.faults import FaultInjector
from sentinel.live_reset import (ESCALATION_ACK, OPERATOR, baseline_problems, open_incident_ids,
                                 reset_live, unacknowledged_escalations)

from .fakes import FakeHttpClient
from .test_pipeline import build, make_incident


def live(**kw):
    e = build(**kw)
    e.faults = FaultInjector(e.docker, FakeHttpClient(), e.db, e.audit)
    e.c = SimpleNamespace(db=e.db, audit=e.audit, approvals=e.approvals, faults=e.faults,
                          pipeline=e.pipe, correlator=e.pipe.correlator)
    return e


async def no_sleep(_):
    return None


def pending_approval(e, iid, state="awaiting_approval"):
    now = e.clock.now
    e.db.update("incidents", iid, {"state": state})
    aid = e.db.insert("actions", {"incident_id": iid, "type": "isolate", "target": "gateway",
                                  "reason": "", "status": "awaiting_approval", "attempt": 1,
                                  "created_ts": now})
    appr = e.db.insert("approvals", {"action_id": aid, "incident_id": iid, "status": "pending",
                                     "expires_ts": now + 300, "created_ts": now})
    return aid, appr


async def test_reset_quiets_stuck_incident_pending_approval_and_unacknowledged_escalation():
    e = live()
    stuck = make_incident(e)
    aid, appr = pending_approval(e, stuck)
    old = make_incident(e)
    e.db.update("incidents", old, {"state": "escalated"})
    report = await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)

    assert report["quiet"] is True and report["remaining"] == {
        "open_incidents": [], "pending_approvals": [], "baseline_problems": []}
    assert report["approvals_cancelled"] == [appr]
    assert e.db.get("approvals", appr)["status"] == "cancelled"
    assert e.db.get("actions", aid)["status"] == "cancelled"
    assert e.db.get("incidents", stuck)["state"] == "escalated"
    assert report["incidents"]["escalated"] == [stuck]
    assert sorted(report["escalations_acknowledged"]) == sorted([stuck, old])
    assert open_incident_ids(e.db) == [] and unacknowledged_escalations(e.db) == []
    ack = e.audit.query(incident_id=old, type=ESCALATION_ACK)
    assert len(ack) == 1 and ack[0]["operator"] == OPERATOR
    e.db.close()


async def test_reset_never_deletes_audit_data_and_is_idempotent():
    e = live()
    iid = make_incident(e)
    pending_approval(e, iid)
    before = e.db.query_one("SELECT COUNT(*) AS n FROM audit_log")["n"]
    await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)
    mid = e.db.query_one("SELECT COUNT(*) AS n FROM audit_log")["n"]
    assert mid > before
    second = await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)
    assert second["quiet"] is True and second["escalations_acknowledged"] == []
    assert second["approvals_cancelled"] == [] and second["incidents"] == {"closed": [], "escalated": []}
    assert e.db.query_one("SELECT COUNT(*) AS n FROM audit_log")["n"] > mid  # only appends
    e.db.close()


async def test_open_incident_with_every_alert_cleared_is_closed_not_escalated():
    e = live()
    iid = make_incident(e)
    e.db.execute("UPDATE alerts SET state='cleared' WHERE incident_id=?", (iid,))
    report = await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)
    assert report["incidents"] == {"closed": [iid], "escalated": []}
    assert e.db.get("incidents", iid)["state"] == "resolved"
    e.db.close()


async def test_reset_restores_bad_tag_replica_and_isolated_container():
    e = live()
    # off baseline: orders-api on the faulty image with FAULTY=1, gateway isolated
    e.faults._recreate(e.docker.containers.get("orders-api"), "faulty")
    e.docker.networks.get("sentinel-app").disconnect(e.docker.containers.get("gateway"))
    assert baseline_problems(e.c)
    report = await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)
    assert report["quiet"] is True and baseline_problems(e.c) == []
    assert "orders-api" in report["faults_reset"]["recreated"]
    assert "gateway" in report["faults_reset"]["reconnected"]
    e.db.close()


async def test_pending_approval_without_incident_is_cancelled():
    e = live()
    iid = make_incident(e)
    e.db.update("incidents", iid, {"state": "resolved"})
    _, appr = pending_approval(e, iid, state="resolved")
    report = await reset_live(e.c, wait=0, sleep=no_sleep, clock=e.clock)
    assert report["approvals_cancelled"] == [appr] and report["quiet"] is True
    assert [x for x in e.audit.query(type=audit_events.CONFIG_CHANGE, limit=50)
            if x["payload"].get("live_reset") == "approval_cancelled"]
    e.db.close()
