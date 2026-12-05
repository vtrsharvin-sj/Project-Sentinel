import asyncio
import sqlite3

import pytest

from sentinel import audit as A
from sentinel.audit import AuditLog
from sentinel.db import Database


@pytest.fixture
def log():
    db = Database(":memory:")
    yield AuditLog(db)
    db.close()


def test_append_returns_entry_and_persists(log):
    e = log.append(A.STATE_CHANGE, incident_id=1, operator="op", payload={"to": "DETECTED"})
    assert e["id"] >= 1 and e["type"] == "state_change" and e["payload"] == {"to": "DETECTED"}
    assert log.get(e["id"]) == e


def test_constants_cover_required_types():
    for t in ("state_change", "llm_call", "planner_decision", "approval", "rejection",
              "action_executed", "action_refused", "action_deferred", "verification",
              "config_change", "fault_injected", "agent_message", "notification_failed"):
        assert t in A.EVENT_TYPES


def test_filters_and_pagination(log):
    for i in range(5):
        log.append(A.STATE_CHANGE, incident_id=1, payload={"i": i})
    log.append(A.APPROVAL, incident_id=2)
    assert len(log.query(incident_id=1)) == 5
    assert [e["type"] for e in log.query(type=A.APPROVAL)] == ["approval"]
    page = log.query(incident_id=1, limit=2, offset=2)
    assert [e["payload"]["i"] for e in page] == [2, 3]
    assert log.query(newest_first=True, limit=1)[0]["type"] == "approval"
    assert log.count() == 6 and log.count(incident_id=1, type=A.STATE_CHANGE) == 5


def test_append_only_triggers_and_no_mutation_api(log):
    e = log.append(A.APPROVAL)
    with pytest.raises(sqlite3.DatabaseError):
        log._db.execute("UPDATE audit_log SET type='x' WHERE id=?", (e["id"],))
    with pytest.raises(sqlite3.DatabaseError):
        log._db.execute("DELETE FROM audit_log WHERE id=?", (e["id"],))
    assert not any(hasattr(log, n) for n in ("update", "delete", "remove", "clear"))
    assert log.get(e["id"]) == e


def test_sync_subscriber_and_failure_isolation(log):
    seen = []

    def bad(_):
        raise RuntimeError("boom")

    log.subscribe(bad)
    log.subscribe(seen.append)
    e = log.append(A.CONFIG_CHANGE)
    assert seen == [e]
    log.unsubscribe(seen.append)


def test_async_subscriber(log):
    seen = []

    async def cb(entry):
        seen.append(entry)

    async def main():
        log.subscribe(cb)
        e = log.append(A.FAULT_INJECTED)
        await asyncio.sleep(0.01)
        return e

    e = asyncio.run(main())
    assert seen == [e]
