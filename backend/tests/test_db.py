import sqlite3

import pytest

from sentinel.db import Database

TABLES = {
    "metric_samples", "log_lines", "events", "alerts", "incidents", "reports", "actions",
    "approvals", "deployments", "knowledge", "audit_log", "runbooks", "kv_cache",
}


def test_schema_auto_created_in_wal_mode(tmp_path):
    path = tmp_path / "sub" / "new.db"
    db = Database(path)
    assert path.exists()
    names = {r["name"] for r in db.query("SELECT name FROM sqlite_master WHERE type='table'")}
    assert TABLES <= names
    assert db.query_one("PRAGMA journal_mode")["journal_mode"] == "wal"
    idx = {r["name"] for r in db.query("SELECT name FROM sqlite_master WHERE type='index'")}
    assert "idx_metric_samples_smt" in idx
    db.close()


def test_metric_sample_round_trip(tmp_path):
    db = Database(tmp_path / "t.db")
    db.insert_metric_sample(100.5, "gateway", "cpu", 42.25)
    rows = db.query_metric_samples(service="gateway", metric="cpu")
    assert [(r["ts"], r["service"], r["metric"], r["value"]) for r in rows] == [
        (100.5, "gateway", "cpu", 42.25)
    ]
    db.close()


def test_purge_keeps_cutoff_and_newer(tmp_path):
    db = Database(tmp_path / "t.db")
    db.insert_metric_samples([(t, "a", "cpu", 1.0) for t in (1, 5, 10, 11)])
    db.insert_log_line(2, "a", "error", "x")
    db.insert_event(20, "a", "deploy")
    db.purge(10)
    assert [r["ts"] for r in db.query_metric_samples()] == [10, 11]
    assert db.query("SELECT * FROM log_lines") == []
    assert len(db.query("SELECT * FROM events")) == 1
    db.close()


def test_audit_log_is_append_only(tmp_path):
    db = Database(tmp_path / "t.db")
    aid = db.append_audit("test", {"a": 1}, incident_id=1)
    with pytest.raises(sqlite3.DatabaseError):
        db.execute("UPDATE audit_log SET type='x' WHERE id=?", (aid,))
    with pytest.raises(sqlite3.DatabaseError):
        db.execute("DELETE FROM audit_log WHERE id=?", (aid,))
    db.purge(1e12)
    assert len(db.query("SELECT * FROM audit_log")) == 1
    db.close()


def test_insert_update_get_and_reopen(tmp_path):
    path = tmp_path / "t.db"
    db = Database(path)
    iid = db.insert("incidents", {"state": "detected", "severity": 5, "created_ts": 1.0})
    db.update("incidents", iid, {"state": "resolved"})
    db.cache_set("k", {"v": 1})
    db.close()
    db2 = Database(path)  # existing file reopens without error
    assert db2.get("incidents", iid)["state"] == "resolved"
    assert db2.cache_get("k") == {"v": 1}
    with pytest.raises(ValueError):
        db2.insert("incidents; DROP TABLE x", {"a": 1})
    db2.close()


def test_async_run(tmp_path):
    import asyncio

    db = Database(tmp_path / "t.db")

    async def go():
        await db.run(db.insert_metric_sample, 1.0, "s", "m", 2.0)
        return await db.run(db.query_metric_samples)

    assert len(asyncio.run(go())) == 1
    db.close()
