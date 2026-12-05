"""SQLite access layer: schema creation, helpers and retention purge.

Uses the stdlib sqlite3 with a single shared connection guarded by an RLock,
so it is thread-safe. Async callers can use ``await db.run(fn, *args)`` to
run any method in a worker thread.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Optional

DEPLOY_KIND_DEPLOY = "deploy"
DEPLOY_KIND_ROLLBACK = "rollback"
DEPLOY_KIND_RESTORE = "restore"

SCHEMA = """
CREATE TABLE IF NOT EXISTS metric_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL, service TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metric_samples_smt ON metric_samples(service, metric, ts);
CREATE INDEX IF NOT EXISTS idx_metric_samples_ts ON metric_samples(ts);

CREATE TABLE IF NOT EXISTS log_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL, service TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_log_lines_st ON log_lines(service, ts);
CREATE INDEX IF NOT EXISTS idx_log_lines_ts ON log_lines(ts);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL, service TEXT NOT NULL, type TEXT NOT NULL, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_st ON events(service, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    state TEXT NOT NULL, severity INTEGER NOT NULL DEFAULT 0, rank INTEGER,
    root_candidate TEXT, created_ts REAL NOT NULL, resolved_ts REAL, ttr_seconds REAL,
    type TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_incidents_state ON incidents(state);

CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER, service TEXT NOT NULL, metric TEXT NOT NULL,
    observed REAL, baseline REAL, method TEXT, state TEXT NOT NULL,
    first_ts REAL NOT NULL, last_ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_smt ON alerts(service, metric, last_ts);
CREATE INDEX IF NOT EXISTS idx_alerts_incident ON alerts(incident_id);

CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER, source TEXT, model TEXT, json TEXT, created_ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_incident ON reports(incident_id);

CREATE TABLE IF NOT EXISTS actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER, type TEXT NOT NULL, target TEXT NOT NULL, reason TEXT,
    status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, params_json TEXT,
    created_ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_incident ON actions(incident_id);
CREATE INDEX IF NOT EXISTS idx_actions_target ON actions(target, created_ts);

CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_id INTEGER NOT NULL, status TEXT NOT NULL, operator TEXT,
    decided_ts REAL, expires_ts REAL, reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);

CREATE TABLE IF NOT EXISTS deployments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service TEXT NOT NULL, image_tag TEXT, previous_tag TEXT, ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployments_st ON deployments(service, ts);

CREATE TABLE IF NOT EXISTS knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER, service TEXT, category TEXT, signature TEXT,
    root_cause TEXT, action TEXT, outcome TEXT, ttr_seconds REAL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_cat ON knowledge(category, service);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL, incident_id INTEGER, type TEXT NOT NULL, operator TEXT,
    payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_incident ON audit_log(incident_id);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log(type);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE IF NOT EXISTS runbooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER, title TEXT, body TEXT, created_ts REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS kv_cache (
    key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_ts REAL NOT NULL
);
"""

# table -> timestamp column used for retention purge (audit_log is never purged)
RETENTION_COLUMNS = {
    "metric_samples": "ts",
    "log_lines": "ts",
    "events": "ts",
}


class Database:
    """Thread-safe SQLite wrapper. Creates the file and schema if missing."""

    def __init__(self, path: str | Path = "sentinel.db") -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        self._conn.executescript(SCHEMA)
        # backward-compatible migration: incidents.type added after first release
        cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(incidents)")}
        if "type" not in cols:
            self._conn.execute("ALTER TABLE incidents ADD COLUMN type TEXT NOT NULL DEFAULT 'active'")
        # additive: approvals.incident_id / impact_preview_json / created_ts
        acols = {r["name"] for r in self._conn.execute("PRAGMA table_info(approvals)")}
        for col, decl in (("incident_id", "INTEGER"), ("impact_preview_json", "TEXT"), ("created_ts", "REAL")):
            if col not in acols:
                self._conn.execute(f"ALTER TABLE approvals ADD COLUMN {col} {decl}")

    # -- lifecycle -------------------------------------------------------
    def close(self) -> None:
        with self._lock:
            self._conn.close()

    async def run(self, fn, *args, **kwargs):
        """Run a (blocking) Database method in a worker thread."""
        return await asyncio.to_thread(fn, *args, **kwargs)

    # -- generic helpers -------------------------------------------------
    def execute(self, sql: str, params: Iterable[Any] = ()) -> int:
        """Execute a write statement; returns lastrowid."""
        with self._lock:
            return self._conn.execute(sql, tuple(params)).lastrowid

    def executemany(self, sql: str, rows: Iterable[Iterable[Any]]) -> None:
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                self._conn.executemany(sql, [tuple(r) for r in rows])
                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, tuple(params)).fetchall()]

    def query_one(self, sql: str, params: Iterable[Any] = ()) -> Optional[dict[str, Any]]:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    def insert(self, table: str, row: dict[str, Any]) -> int:
        _check_ident(table)
        kind = None
        if table == "deployments" and "kind" in row:
            # 'kind' is not a column: it only labels the mirrored event (deploy|rollback|restore)
            row = dict(row)
            kind = row.pop("kind")
        cols = list(row)
        for c in cols:
            _check_ident(c)
        sql = f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})"
        row_id = self.execute(sql, [row[c] for c in cols])
        if table == "deployments":
            self._mirror_deployment(row_id, row, kind or DEPLOY_KIND_DEPLOY)
        return row_id

    def _mirror_deployment(self, deployment_id: int, row: dict[str, Any], kind: str) -> None:
        """Mirror a deployments row into events (type 'deployment') for the rule-based analyzer."""
        self.insert_event(
            row.get("ts") if row.get("ts") is not None else time.time(),
            row.get("service", ""), "deployment",
            {"deployment_id": deployment_id, "image_tag": row.get("image_tag"),
             "previous_tag": row.get("previous_tag"), "kind": kind},
        )

    def record_deployment_event(self, service: str, image_tag: Optional[str], previous_tag: Optional[str],
                                kind: str, ts: Optional[float] = None) -> int:
        """Record a 'deployment' event only (no deployments row, so it never becomes a rollback target).

        Used for a baseline restore (kind 'restore') and out-of-band image changes seen by the
        Collector (kind 'deploy').
        """
        return self.insert_event(
            ts if ts is not None else time.time(), service, "deployment",
            {"image_tag": image_tag, "previous_tag": previous_tag, "kind": kind},
        )

    def update(self, table: str, row_id: int, values: dict[str, Any]) -> None:
        _check_ident(table)
        for c in values:
            _check_ident(c)
        sets = ", ".join(f"{c}=?" for c in values)
        self.execute(f"UPDATE {table} SET {sets} WHERE id=?", [*values.values(), row_id])

    def get(self, table: str, row_id: int) -> Optional[dict[str, Any]]:
        _check_ident(table)
        return self.query_one(f"SELECT * FROM {table} WHERE id=?", (row_id,))

    # -- metric samples --------------------------------------------------
    def insert_metric_sample(self, ts: float, service: str, metric: str, value: float) -> int:
        return self.execute(
            "INSERT INTO metric_samples (ts, service, metric, value) VALUES (?,?,?,?)",
            (ts, service, metric, value),
        )

    def insert_metric_samples(self, samples: Iterable[tuple[float, str, str, float]]) -> None:
        self.executemany(
            "INSERT INTO metric_samples (ts, service, metric, value) VALUES (?,?,?,?)", samples
        )

    def query_metric_samples(
        self,
        service: Optional[str] = None,
        metric: Optional[str] = None,
        since: Optional[float] = None,
        until: Optional[float] = None,
        limit: Optional[int] = None,
    ) -> list[dict[str, Any]]:
        where, params = [], []
        for col, val in (("service", service), ("metric", metric)):
            if val is not None:
                where.append(f"{col}=?")
                params.append(val)
        if since is not None:
            where.append("ts>=?")
            params.append(since)
        if until is not None:
            where.append("ts<=?")
            params.append(until)
        sql = "SELECT * FROM metric_samples"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY ts ASC, id ASC"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit)
        return self.query(sql, params)

    # -- logs / events ---------------------------------------------------
    def insert_log_line(self, ts: float, service: str, severity: str, message: str) -> int:
        return self.execute(
            "INSERT INTO log_lines (ts, service, severity, message) VALUES (?,?,?,?)",
            (ts, service, severity, message),
        )

    def insert_event(self, ts: float, service: str, type_: str, detail: Any = None) -> int:
        if detail is not None and not isinstance(detail, str):
            detail = json.dumps(detail)
        return self.execute(
            "INSERT INTO events (ts, service, type, detail) VALUES (?,?,?,?)",
            (ts, service, type_, detail),
        )

    # -- audit log (append-only) ----------------------------------------
    def append_audit(
        self,
        type_: str,
        payload: Any = None,
        incident_id: Optional[int] = None,
        operator: Optional[str] = None,
        ts: Optional[float] = None,
    ) -> int:
        return self.execute(
            "INSERT INTO audit_log (ts, incident_id, type, operator, payload_json) VALUES (?,?,?,?,?)",
            (ts if ts is not None else time.time(), incident_id, type_, operator,
             json.dumps(payload) if payload is not None else None),
        )

    # -- retention -------------------------------------------------------
    def purge(self, cutoff_ts: float) -> dict[str, int]:
        """Delete rows strictly older than cutoff_ts from time-series tables.

        Rows at or after the cutoff are kept. audit_log is never purged.
        """
        deleted: dict[str, int] = {}
        with self._lock:
            for table, col in RETENTION_COLUMNS.items():
                cur = self._conn.execute(f"DELETE FROM {table} WHERE {col} < ?", (cutoff_ts,))
                deleted[table] = cur.rowcount
        return deleted

    def purge_older_than(self, retention_seconds: float, now: Optional[float] = None) -> dict[str, int]:
        now = time.time() if now is None else now
        return self.purge(now - retention_seconds)

    # -- cache -----------------------------------------------------------
    def cache_set(self, key: str, value: Any, now: Optional[float] = None) -> None:
        self.execute(
            "INSERT INTO kv_cache (key, value_json, updated_ts) VALUES (?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_ts=excluded.updated_ts",
            (key, json.dumps(value), time.time() if now is None else now),
        )

    def cache_get(self, key: str) -> Any:
        row = self.query_one("SELECT value_json FROM kv_cache WHERE key=?", (key,))
        return json.loads(row["value_json"]) if row else None


def _check_ident(name: str) -> None:
    if not name.replace("_", "").isalnum():
        raise ValueError(f"invalid identifier: {name!r}")
