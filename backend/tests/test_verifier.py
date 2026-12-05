"""Tests for the Verifier (Requirements 6.1, 6.2, 6.3, 6.8)."""
import asyncio

from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.detector import Detector
from sentinel.verifier import Verifier


def _setup(health=1.0, cpu=20.0, alert_state="active", stabilization=30, probe=None):
    db = Database(":memory:")
    inc_id = db.insert("incidents", {"state": "verifying", "created_ts": 1.0})
    db.insert("alerts", {"incident_id": inc_id, "service": "orders-api", "metric": "cpu_percent",
                         "observed": 99.0, "method": "rule", "state": alert_state,
                         "first_ts": 1.0, "last_ts": 2.0})
    db.insert_metric_sample(10.0, "orders-api", "health_ok", health)
    db.insert_metric_sample(10.0, "orders-api", "cpu_percent", cpu)
    sleeps = []

    async def sleep(d):
        sleeps.append(d)

    audit = AuditLog(db)
    v = Verifier(db, Detector(db), probe, audit, Settings(stabilization_seconds=stabilization),
                 sleep=sleep)
    return v, db, audit, {"id": inc_id}, sleeps


def test_success_resolves_and_audits():
    v, db, audit, inc, sleeps = _setup()
    r = asyncio.run(v.verify(inc, "orders-api"))
    assert r.resolved and r.health_ok and r.remaining_active_alerts == []
    assert r.observed["orders-api.cpu_percent"] == 20.0
    assert sleeps == [30]
    e = audit.query(incident_id=inc["id"], type="verification")[0]
    assert e["payload"]["passed"] is True and e["payload"]["health_ok"] is True
    assert e["payload"]["observed"]["orders-api.cpu_percent"] == 20.0
    assert e["payload"]["remaining_alerts"] == []


def test_remaining_alert_fails():
    v, db, audit, inc, _ = _setup(cpu=99.0)
    r = asyncio.run(v.verify(inc, "orders-api"))
    assert not r.resolved and r.health_ok
    assert r.remaining_active_alerts[0]["metric"] == "cpu_percent"
    assert audit.query(incident_id=inc["id"], type="verification")[0]["payload"]["passed"] is False


def test_cleared_alert_passes_even_if_value_high():
    v, db, audit, inc, _ = _setup(cpu=99.0, alert_state="cleared")
    assert asyncio.run(v.verify(inc, "orders-api")).resolved


def test_health_failing_fails():
    v, db, audit, inc, _ = _setup(health=0.0)
    r = asyncio.run(v.verify(inc, "orders-api"))
    assert not r.resolved and not r.health_ok and r.remaining_active_alerts == []
    assert "health" in r.detail


def test_live_probe_failure_fails():
    async def probe(service):
        return False

    v, _db, _audit, inc, _s = _setup(probe=probe)
    assert not asyncio.run(v.verify(inc, "orders-api")).resolved


def test_stabilization_wait_honoured():
    v, db, audit, inc, sleeps = _setup(stabilization=7)
    asyncio.run(v.verify(inc, "orders-api"))
    assert sleeps == [7]


def test_target_service_is_derived_from_incident_when_omitted():
    v, db, _, inc, _ = _setup()
    db.update("incidents", inc["id"], {"root_candidate": "orders-api"})
    r = asyncio.run(v.verify(inc))  # no target: root_candidate of the stored incident
    assert r.resolved and r.observed["orders-api.health_ok"] == 1.0
    r2 = asyncio.run(v.verify({"id": inc["id"], "alerts": [{"service": "orders-api", "metric": "cpu_percent"}]}))
    assert r2.resolved


def test_target_service_not_derivable_raises():
    import pytest
    v, _, _, _, _ = _setup()
    with pytest.raises(ValueError):
        asyncio.run(v.verify({"id": None}))


def test_verification_agent_passes_optional_target():
    from sentinel.agents import MessageBus, VerificationAgent
    v, db, audit, inc, _ = _setup()
    agent = VerificationAgent(MessageBus(audit), v)
    msg = asyncio.run(agent.verify(inc, target_service="orders-api"))
    assert msg.resolved and msg.incident_id == inc["id"]
    msg2 = asyncio.run(agent.verify({**inc, "alerts": [{"service": "orders-api", "metric": "cpu_percent"}]}))
    assert msg2.resolved
