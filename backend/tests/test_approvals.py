import asyncio

import pytest
from hypothesis import given, strategies as st

from sentinel import audit as ev
from sentinel.approvals import (
    APPROVE, APPROVED, CANCEL, CANCELLED, EXPIRE, EXPIRED, PENDING, REJECT, REJECTED, TERMINAL,
    ApprovalService, ApprovalStateError, transition,
)
from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.models import RecoveryAction

T0 = 1000.0


class Clock:
    def __init__(self):
        self.now = T0

    def __call__(self):
        return self.now


def make(timeout=600):
    db = Database(":memory:")
    audit = AuditLog(db)
    clock = Clock()
    svc = ApprovalService(db, audit, Settings(approval_timeout_seconds=timeout), clock)
    aid = db.insert("actions", {"type": "rollback", "target": "orders-api", "status": "planned", "created_ts": T0})
    return db, audit, clock, svc, RecoveryAction(id=aid, incident_id=7, type="rollback", target="orders-api")


def types(audit):
    return [e["type"] for e in audit.query()]


def test_create_pending_with_expiry_and_preview():
    _, _, _, svc, act = make(timeout=120)
    a = svc.create(act, 7, {"dependents": ["gateway"]})
    assert a.status == PENDING and a.action_id == act.id and a.incident_id == 7
    assert a.expires_ts == T0 + 120
    assert a.impact_preview == {"dependents": ["gateway"]}
    assert [p.id for p in svc.list_pending()] == [a.id]


def test_approve_records_operator_time_and_audit():
    _, audit, clock, svc, act = make()
    a = svc.create(act, 7)
    clock.now = T0 + 5
    d = svc.approve(a.id, "alice")
    assert (d.status, d.operator, d.decided_ts) == (APPROVED, "alice", T0 + 5)
    [entry] = audit.query(type=ev.APPROVAL)
    assert entry["operator"] == "alice" and entry["incident_id"] == 7
    assert svc.list_pending() == []


def test_reject_records_reason_and_audits_rejection():
    _, audit, _, svc, act = make()
    a = svc.create(act, 7)
    d = svc.reject(a.id, "bob", "too risky")
    assert (d.status, d.operator, d.reason) == (REJECTED, "bob", "too risky")
    [entry] = audit.query(type=ev.REJECTION)
    assert entry["payload"]["reason"] == "too risky" and entry["operator"] == "bob"
    assert audit.count(type=ev.APPROVAL) == 0


def test_expire_due_marks_and_audits():
    _, audit, clock, svc, act = make(timeout=60)
    a = svc.create(act, 7)
    clock.now = T0 + 30
    assert svc.expire_due() == []
    clock.now = T0 + 61
    [e] = svc.expire_due()
    assert e.id == a.id and e.status == EXPIRED
    assert audit.count(type=ev.APPROVAL_EXPIRED) == 1
    assert svc.expire_due() == []  # not expired twice


@pytest.mark.parametrize("second", ["approve", "reject"])
@pytest.mark.parametrize("first", ["approve", "reject", "cancel"])
def test_double_decision_rejected_and_changes_nothing(first, second):
    db, audit, _, svc, act = make()
    a = svc.create(act, 7)
    {"approve": lambda: svc.approve(a.id, "x"), "reject": lambda: svc.reject(a.id, "x", "r"),
     "cancel": lambda: svc.cancel(a.id)}[first]()
    before_row, before_audit = db.get("approvals", a.id), audit.count()
    with pytest.raises(ApprovalStateError):
        svc.approve(a.id, "y") if second == "approve" else svc.reject(a.id, "y", "z")
    assert db.get("approvals", a.id) == before_row and audit.count() == before_audit


def test_expired_approval_cannot_be_approved_or_rejected():
    db, audit, clock, svc, act = make(timeout=60)
    a = svc.create(act, 7)
    clock.now = T0 + 100
    # lapsed but not yet swept
    with pytest.raises(ApprovalStateError):
        svc.approve(a.id, "alice")
    svc.expire_due()
    n = audit.count()
    with pytest.raises(ApprovalStateError):
        svc.approve(a.id, "alice")
    with pytest.raises(ApprovalStateError):
        svc.reject(a.id, "alice", "no")
    assert svc.get(a.id).status == EXPIRED and svc.get(a.id).operator is None
    assert audit.count() == n and audit.count(type=ev.APPROVAL) == 0


def test_cancelled_cannot_be_approved():
    _, audit, _, svc, act = make()
    a = svc.create(act, 7)
    assert svc.cancel(a.id).status == CANCELLED
    with pytest.raises(ApprovalStateError):
        svc.approve(a.id, "alice")
    assert audit.count(type=ev.APPROVAL) == 0


def test_wait_for_decision_returns_final_status():
    async def go():
        _, _, _, svc, act = make()
        a = svc.create(act, 7)
        waiter = asyncio.create_task(svc.wait_for_decision(a.id, poll_interval=0.05))
        await asyncio.sleep(0.02)
        assert not waiter.done()
        svc.approve(a.id, "alice")
        assert await asyncio.wait_for(waiter, 2) == APPROVED

    asyncio.run(go())


def test_expire_loop_wakes_waiter_with_expired():
    async def go():
        _, _, clock, svc, act = make(timeout=60)
        a = svc.create(act, 7)
        waiter = asyncio.create_task(svc.wait_for_decision(a.id, poll_interval=0.05))
        task = svc.start_expire_loop(interval=0.02)
        clock.now = T0 + 120
        assert await asyncio.wait_for(waiter, 2) == EXPIRED
        task.cancel()

    asyncio.run(go())


@given(
    status=st.sampled_from([PENDING, *sorted(TERMINAL)]),
    event=st.sampled_from([APPROVE, REJECT, CANCEL, EXPIRE]),
    expires=st.floats(0, 2000),
    now=st.floats(0, 2000),
)
def test_transition_only_leaves_pending(status, event, expires, now):
    try:
        new = transition(status, expires, event, now)
    except ApprovalStateError:
        return
    assert status == PENDING and new in TERMINAL
    if new in (APPROVED, REJECTED):
        assert now <= expires
