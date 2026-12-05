"""Example tests for Safeguards (Requirements 5.4, 5.5, 5.11-5.13, 11.7)."""
import pytest

from sentinel import audit as ev
from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.models import RecoveryAction
from sentinel.safeguards import (
    ALLOW, DEFER, DRY_RUN, NEEDS_APPROVAL, REFUSE, Safeguards,
)

NOW = 10_000.0
MANAGED = {"sentinel.managed": "true"}


def lookup(name):
    return {"orders-api": MANAGED, "gateway": MANAGED, "postgres": MANAGED,
            "other": {"sentinel.managed": "false"}}.get(name)


def make(**kw):
    db = Database(":memory:")
    audit = AuditLog(db)
    sg = Safeguards(db, audit, Settings(**kw), clock=lambda: NOW)
    return db, audit, sg


def act(type_="restart", target="orders-api", id_=None):
    return RecoveryAction(id=id_, type=type_, target=target, reason="r")


def test_unlabelled_target_refused_and_audited():
    _, audit, sg = make()
    assert sg.check(act(target="other"), lookup).kind == REFUSE
    assert sg.check(act(target="missing"), lookup).kind == REFUSE
    assert audit.count(type=ev.ACTION_REFUSED) == 2


def test_unknown_type_refused():
    _, audit, sg = make()
    assert sg.check(act("delete"), lookup).kind == REFUSE
    assert audit.count(type=ev.ACTION_REFUSED) == 1


def test_restart_allowed_without_audit():
    _, audit, sg = make()
    assert sg.check(act("restart"), lookup).kind == ALLOW
    assert sg.check(act("scale"), lookup).kind == ALLOW
    assert audit.count() == 0


@pytest.mark.parametrize("t", ["rollback", "isolate"])
def test_sensitive_needs_approval_until_approved(t):
    db, _, sg = make()
    aid = db.insert("actions", {"type": t, "target": "orders-api", "status": "planned", "created_ts": NOW})
    a = act(t, id_=aid)
    assert sg.check(a, lookup).kind == NEEDS_APPROVAL
    db.insert("approvals", {"action_id": aid, "status": "pending"})
    assert sg.check(a, lookup).kind == NEEDS_APPROVAL
    db.insert("approvals", {"action_id": aid, "status": "approved", "operator": "op", "decided_ts": NOW})
    assert sg.check(a, lookup).kind == ALLOW


def test_rate_limit_defers_then_frees_up():
    db, audit, sg = make(rate_limit_actions=2, rate_limit_window=100, cool_down_seconds=0)
    sg.record_applied(act(target="gateway"), now=NOW - 90)
    sg.record_applied(act(target="postgres"), now=NOW - 10)
    d = sg.check(act(), lookup)
    assert d.kind == DEFER and d.retry_after == pytest.approx(10)
    assert audit.count(type=ev.ACTION_DEFERRED) == 1
    assert sg.check(act(), lookup, now=NOW + 11).kind == ALLOW


def test_cool_down_defers_same_service_only():
    _, audit, sg = make(cool_down_seconds=60)
    sg.record_applied(act(), now=NOW - 20)
    d = sg.check(act(), lookup)
    assert d.kind == DEFER and d.retry_after == pytest.approx(40)
    assert sg.check(act(target="gateway"), lookup).kind == ALLOW
    assert sg.check(act(), lookup, now=NOW + 40).kind == ALLOW
    assert audit.count(type=ev.ACTION_DEFERRED) == 1


def test_dry_run_decision_audited():
    _, audit, sg = make(dry_run=True)
    assert sg.check(act(), lookup).kind == DRY_RUN
    assert audit.count(type=ev.DRY_RUN_ACTION) == 1


def test_dry_run_runtime_toggle_audited():
    _, audit, sg = make()
    assert sg.check(act(), lookup).kind == ALLOW
    sg.set_dry_run(True, "alice")
    assert sg.check(act(), lookup).kind == DRY_RUN
    sg.set_dry_run(False, "alice")
    assert sg.check(act(), lookup).kind == ALLOW
    entries = audit.query(type=ev.CONFIG_CHANGE)
    assert [e["payload"]["new"] for e in entries] == [True, False]
    assert entries[0]["operator"] == "alice"


def test_toggle_disabled_raises():
    _, audit, sg = make(dry_run_toggle_enabled=False)
    with pytest.raises(PermissionError):
        sg.set_dry_run(True, "alice")
    assert not sg.dry_run and audit.count() == 0
