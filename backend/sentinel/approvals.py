"""Approval_Request lifecycle (Requirements 5.7-5.10, 11.8).

States: pending -> approved | rejected | expired | cancelled. Every non-pending
state is terminal. ``transition`` is a pure function over (status, expires_ts,
event, now) so the state machine can be property-tested without a database.

This service only owns the approval record and its audit entries. Changing the
Incident_State (awaiting_approval / escalated) is the pipeline's job, driven by
the status returned from ``wait_for_decision``. A refused transition therefore
never touches the incident and never writes an approval audit entry.
"""
from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from . import audit as ev
from .audit import AuditLog
from .config import Settings
from .db import Database

log = logging.getLogger(__name__)

PENDING = "pending"
APPROVED = "approved"
REJECTED = "rejected"
EXPIRED = "expired"
CANCELLED = "cancelled"

TERMINAL = frozenset({APPROVED, REJECTED, EXPIRED, CANCELLED})

APPROVE = "approve"
REJECT = "reject"
CANCEL = "cancel"
EXPIRE = "expire"

_TARGET = {APPROVE: APPROVED, REJECT: REJECTED, CANCEL: CANCELLED, EXPIRE: EXPIRED}


class ApprovalStateError(Exception):
    """The requested transition is not allowed from the approval's current state."""


class ApprovalNotFound(LookupError):
    pass


def is_lapsed(status: str, expires_ts: Optional[float], now: float) -> bool:
    """True when a pending request is past its timeout."""
    return status == PENDING and expires_ts is not None and now > expires_ts


def transition(status: str, expires_ts: Optional[float], event: str, now: float) -> str:
    """Pure state machine. Returns the new status or raises ApprovalStateError.

    - Only a pending request can change state.
    - A pending request past its timeout can only be expired (or cancelled);
      it can no longer be approved or rejected.
    """
    if event not in _TARGET:
        raise ValueError(f"unknown approval event: {event!r}")
    if status != PENDING:
        raise ApprovalStateError(f"approval is already {status}")
    if event in (APPROVE, REJECT) and is_lapsed(status, expires_ts, now):
        raise ApprovalStateError("approval has expired")
    if event == EXPIRE and not is_lapsed(status, expires_ts, now):
        raise ApprovalStateError("approval has not reached its timeout")
    return _TARGET[event]


@dataclass(frozen=True)
class Approval:
    id: int
    action_id: int
    incident_id: Optional[int]
    status: str
    operator: Optional[str]
    decided_ts: Optional[float]
    expires_ts: Optional[float]
    reason: Optional[str]
    impact_preview: Optional[dict[str, Any]]
    created_ts: Optional[float]


def _from_row(row: dict[str, Any]) -> Approval:
    raw = row.get("impact_preview_json")
    return Approval(
        id=row["id"], action_id=row["action_id"], incident_id=row.get("incident_id"),
        status=row["status"], operator=row.get("operator"), decided_ts=row.get("decided_ts"),
        expires_ts=row.get("expires_ts"), reason=row.get("reason"),
        impact_preview=json.loads(raw) if raw else None, created_ts=row.get("created_ts"),
    )


class ApprovalService:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        settings: Settings,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._db = db
        self._audit = audit
        self._settings = settings
        self._clock = clock
        self._lock = threading.RLock()
        self._waiters: dict[int, list[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = {}

    # -- create / read ---------------------------------------------------
    def create(self, action: Any, incident_id: Optional[int],
               impact_preview: Optional[dict[str, Any]] = None) -> Approval:
        """Create a pending request for ``action`` (a RecoveryAction with an id)."""
        action_id = getattr(action, "id", None)
        if action_id is None:
            raise ValueError("action must be persisted (id is required) to request approval")
        now = self._clock()
        with self._lock:
            row_id = self._db.insert("approvals", {
                "action_id": action_id, "incident_id": incident_id, "status": PENDING,
                "expires_ts": now + self._settings.approval_timeout_seconds,
                "impact_preview_json": json.dumps(impact_preview) if impact_preview is not None else None,
                "created_ts": now,
            })
        return self.get(row_id)  # type: ignore[return-value]

    def get(self, approval_id: int) -> Optional[Approval]:
        row = self._db.get("approvals", approval_id)
        return _from_row(row) if row else None

    def list_pending(self) -> list[Approval]:
        rows = self._db.query("SELECT * FROM approvals WHERE status=? ORDER BY id", (PENDING,))
        return [_from_row(r) for r in rows]

    def get_for_action(self, action_id: int) -> Optional[Approval]:
        row = self._db.query_one(
            "SELECT * FROM approvals WHERE action_id=? ORDER BY id DESC LIMIT 1", (action_id,))
        return _from_row(row) if row else None

    # -- decisions -------------------------------------------------------
    def _apply(self, approval_id: int, event: str, values: dict[str, Any], now: float) -> Approval:
        """Validate the transition and persist it atomically; raises before any write."""
        with self._lock:
            cur = self.get(approval_id)
            if cur is None:
                raise ApprovalNotFound(f"approval {approval_id} not found")
            new_status = transition(cur.status, cur.expires_ts, event, now)
            self._db.update("approvals", approval_id, {"status": new_status, **values})
            updated = self.get(approval_id)
        self._notify(approval_id)
        return updated  # type: ignore[return-value]

    def approve(self, approval_id: int, operator: str) -> Approval:
        now = self._clock()
        a = self._apply(approval_id, APPROVE, {"operator": operator, "decided_ts": now}, now)
        self._audit.append(ev.APPROVAL, incident_id=a.incident_id, operator=operator, payload={
            "approval_id": a.id, "action_id": a.action_id, "decided_ts": now})
        return a

    def reject(self, approval_id: int, operator: str, reason: str) -> Approval:
        now = self._clock()
        a = self._apply(approval_id, REJECT,
                        {"operator": operator, "decided_ts": now, "reason": reason}, now)
        self._audit.append(ev.REJECTION, incident_id=a.incident_id, operator=operator, payload={
            "approval_id": a.id, "action_id": a.action_id, "reason": reason, "decided_ts": now})
        return a

    def cancel(self, approval_id: int) -> Approval:
        now = self._clock()
        return self._apply(approval_id, CANCEL, {"decided_ts": now}, now)

    def expire_due(self, now: Optional[float] = None) -> list[Approval]:
        """Expire every pending request past its timeout; audit each as approval_expired."""
        now = self._clock() if now is None else now
        rows = self._db.query(
            "SELECT id FROM approvals WHERE status=? AND expires_ts IS NOT NULL AND expires_ts<? ORDER BY id",
            (PENDING, now))
        expired: list[Approval] = []
        for r in rows:
            try:
                a = self._apply(r["id"], EXPIRE, {"decided_ts": now}, now)
            except ApprovalStateError:  # decided concurrently
                continue
            self._audit.append(ev.APPROVAL_EXPIRED, incident_id=a.incident_id, payload={
                "approval_id": a.id, "action_id": a.action_id, "expires_ts": a.expires_ts})
            expired.append(a)
        return expired

    # -- async waiting ---------------------------------------------------
    def _notify(self, approval_id: int) -> None:
        with self._lock:
            waiters = self._waiters.pop(approval_id, [])
        for loop, event in waiters:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:  # loop closed
                pass

    async def wait_for_decision(self, approval_id: int, poll_interval: float = 1.0,
                                timeout: Optional[float] = None) -> str:
        """Wait until the approval leaves ``pending`` and return its final status.

        Wakes immediately on in-process transitions and re-reads the database
        every ``poll_interval`` seconds as a fallback. ``timeout`` (seconds)
        raises asyncio.TimeoutError; by default it waits until a decision,
        cancellation or expiry.
        """
        async def _wait() -> str:
            loop = asyncio.get_running_loop()
            while True:
                event = asyncio.Event()
                with self._lock:
                    self._waiters.setdefault(approval_id, []).append((loop, event))
                a = self.get(approval_id)
                if a is None:
                    raise ApprovalNotFound(f"approval {approval_id} not found")
                if a.status != PENDING:
                    return a.status
                try:
                    await asyncio.wait_for(event.wait(), poll_interval)
                except asyncio.TimeoutError:
                    pass
                finally:
                    with self._lock:
                        lst = self._waiters.get(approval_id, [])
                        if (loop, event) in lst:
                            lst.remove((loop, event))

        if timeout is None:
            return await _wait()
        return await asyncio.wait_for(_wait(), timeout)

    async def run_expire_loop(self, interval: float = 5.0) -> None:
        """Background loop that expires overdue requests until cancelled."""
        while True:
            try:
                await self._db.run(self.expire_due)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("approval expiry sweep failed")
            await asyncio.sleep(interval)

    def start_expire_loop(self, interval: float = 5.0) -> "asyncio.Task[None]":
        return asyncio.get_running_loop().create_task(self.run_expire_loop(interval))
