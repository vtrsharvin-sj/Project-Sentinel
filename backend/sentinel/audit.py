"""Audit_Log: append-only record of every decision and action.

Wraps ``Database``. Exposes only append and read operations; the underlying
table also has triggers that abort UPDATE and DELETE.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import time
from typing import Any, Awaitable, Callable, Optional, Union

from .db import Database

log = logging.getLogger(__name__)

# Event type constants
STATE_CHANGE = "state_change"
LLM_CALL = "llm_call"
PLANNER_DECISION = "planner_decision"
APPROVAL = "approval"
REJECTION = "rejection"
ACTION_EXECUTED = "action_executed"
ACTION_REFUSED = "action_refused"
ACTION_DEFERRED = "action_deferred"
VERIFICATION = "verification"
CONFIG_CHANGE = "config_change"
FAULT_INJECTED = "fault_injected"
FAULT_REFUSED = "fault_refused"
AGENT_MESSAGE = "agent_message"
NOTIFICATION_FAILED = "notification_failed"
APPROVAL_EXPIRED = "approval_expired"
ESCALATION = "escalation"
DRY_RUN_ACTION = "dry_run_action"
RECORD_STORED = "record_stored"

EVENT_TYPES = frozenset(
    v for k, v in list(globals().items()) if k.isupper() and isinstance(v, str) and k != "EVENT_TYPES"
)

Subscriber = Callable[[dict[str, Any]], Union[None, Awaitable[None]]]


def _decode(row: dict[str, Any]) -> dict[str, Any]:
    raw = row.get("payload_json")
    out = {k: v for k, v in row.items() if k != "payload_json"}
    out["payload"] = json.loads(raw) if raw is not None else None
    return out


class AuditLog:
    def __init__(self, db: Database) -> None:
        self._db = db
        self._subscribers: list[Subscriber] = []

    # -- subscribers -----------------------------------------------------
    def subscribe(self, callback: Subscriber) -> None:
        """Register a sync or async callback invoked with each new entry."""
        self._subscribers.append(callback)

    def unsubscribe(self, callback: Subscriber) -> None:
        if callback in self._subscribers:
            self._subscribers.remove(callback)

    def _notify(self, entry: dict[str, Any]) -> None:
        for cb in list(self._subscribers):
            try:
                result = cb(entry)
                if inspect.isawaitable(result):
                    try:
                        loop = asyncio.get_running_loop()
                    except RuntimeError:
                        result.close() if hasattr(result, "close") else None
                        continue
                    task = loop.create_task(result)
                    task.add_done_callback(_log_task_error)
            except Exception:  # subscriber failures must never break auditing
                log.exception("audit subscriber failed")

    # -- write -----------------------------------------------------------
    def append(
        self,
        type: str,
        incident_id: Optional[int] = None,
        operator: Optional[str] = None,
        payload: Any = None,
    ) -> dict[str, Any]:
        ts = time.time()
        row_id = self._db.append_audit(type, payload, incident_id, operator, ts)
        entry = {
            "id": row_id,
            "ts": ts,
            "incident_id": incident_id,
            "type": type,
            "operator": operator,
            "payload": json.loads(json.dumps(payload)) if payload is not None else None,
        }
        self._notify(entry)
        return entry

    # -- read ------------------------------------------------------------
    def get(self, entry_id: int) -> Optional[dict[str, Any]]:
        row = self._db.query_one("SELECT * FROM audit_log WHERE id=?", (entry_id,))
        return _decode(row) if row else None

    def query(
        self,
        incident_id: Optional[int] = None,
        type: Optional[str] = None,
        limit: int = 100,
        offset: int = 0,
        newest_first: bool = False,
    ) -> list[dict[str, Any]]:
        where, params = [], []
        if incident_id is not None:
            where.append("incident_id=?")
            params.append(incident_id)
        if type is not None:
            where.append("type=?")
            params.append(type)
        sql = "SELECT * FROM audit_log"
        if where:
            sql += " WHERE " + " AND ".join(where)
        order = "DESC" if newest_first else "ASC"
        sql += f" ORDER BY id {order} LIMIT ? OFFSET ?"
        params += [max(0, int(limit)), max(0, int(offset))]
        return [_decode(r) for r in self._db.query(sql, params)]

    def count(self, incident_id: Optional[int] = None, type: Optional[str] = None) -> int:
        where, params = [], []
        if incident_id is not None:
            where.append("incident_id=?")
            params.append(incident_id)
        if type is not None:
            where.append("type=?")
            params.append(type)
        sql = "SELECT COUNT(*) AS n FROM audit_log"
        if where:
            sql += " WHERE " + " AND ".join(where)
        return self._db.query_one(sql, params)["n"]


def _log_task_error(task: "asyncio.Task") -> None:
    if not task.cancelled() and task.exception() is not None:
        log.error("audit async subscriber failed", exc_info=task.exception())
