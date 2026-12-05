"""Safeguards: managed-label, allowlist, approval, rate limit, cool-down, dry-run.

The decision logic is the pure function ``decide`` over (action, labels, history,
approved, now, config). ``Safeguards`` gathers that input from the database,
audits non-allow outcomes and holds the runtime dry-run flag.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Optional

from . import audit as audit_events
from .audit import AuditLog
from .config import Settings
from .db import Database
from .models import RecoveryAction

MANAGED_LABEL = "sentinel.managed"
ALLOWLIST = frozenset({"restart", "scale", "rollback", "isolate"})
SENSITIVE_ACTIONS = frozenset({"rollback", "isolate"})
APPLIED_STATUS = "executed"

ALLOW = "allow"
DEFER = "defer"
REFUSE = "refuse"
NEEDS_APPROVAL = "needs_approval"
DRY_RUN = "dry_run"

LabelsLookup = Callable[[str], Optional[dict[str, str]]]


@dataclass(frozen=True)
class GuardDecision:
    kind: str
    reason: str = ""
    retry_after: Optional[float] = None  # seconds; only for defer


@dataclass(frozen=True)
class GuardConfig:
    rate_limit_actions: int = 5
    rate_limit_window: float = 300
    cool_down_seconds: float = 60
    dry_run: bool = False
    allowlist: frozenset = ALLOWLIST
    sensitive: frozenset = SENSITIVE_ACTIONS


def decide(
    action_type: str,
    target: str,
    labels: Optional[dict[str, str]],
    history: Iterable[tuple[float, str]],
    approved: bool,
    now: float,
    config: GuardConfig,
) -> GuardDecision:
    """Pure decision. ``history`` holds (timestamp, target) of applied actions."""
    if labels is None or str(labels.get(MANAGED_LABEL, "")).lower() != "true":
        return GuardDecision(REFUSE, f"target '{target}' is not labelled {MANAGED_LABEL}=true")
    if action_type not in config.allowlist:
        return GuardDecision(REFUSE, f"action type '{action_type}' is not in the allowlist")
    if action_type in config.sensitive and not approved:
        return GuardDecision(NEEDS_APPROVAL, f"'{action_type}' is a sensitive action and needs approval")

    hist = list(history)
    window_start = now - config.rate_limit_window
    in_window = sorted(ts for ts, _ in hist if window_start < ts <= now)
    if len(in_window) >= config.rate_limit_actions:
        # the window frees a slot when enough of the oldest actions have aged out
        free_at = in_window[len(in_window) - config.rate_limit_actions] + config.rate_limit_window
        return GuardDecision(DEFER, "rate limit reached", max(0.0, free_at - now))

    last = max((ts for ts, t in hist if t == target and ts <= now), default=None)
    if last is not None and now - last < config.cool_down_seconds:
        return GuardDecision(DEFER, f"cool-down active for '{target}'", last + config.cool_down_seconds - now)

    if config.dry_run:
        return GuardDecision(DRY_RUN, "dry-run mode: action recorded but not applied")
    return GuardDecision(ALLOW, "")


class Safeguards:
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
        self._dry_run = bool(settings.dry_run)

    # -- dry-run toggle --------------------------------------------------
    @property
    def dry_run(self) -> bool:
        return self._dry_run

    def set_dry_run(self, enabled: bool, operator: Optional[str] = None) -> bool:
        if not self._settings.dry_run_toggle_enabled:
            raise PermissionError("dry-run toggling is disabled by configuration")
        previous = self._dry_run
        self._dry_run = bool(enabled)
        self._audit.append(
            audit_events.CONFIG_CHANGE, operator=operator,
            payload={"setting": "dry_run", "old": previous, "new": self._dry_run},
        )
        return self._dry_run

    # -- history ---------------------------------------------------------
    def _config(self) -> GuardConfig:
        s = self._settings
        return GuardConfig(s.rate_limit_actions, s.rate_limit_window, s.cool_down_seconds, self._dry_run)

    def _history(self, since: float) -> list[tuple[float, str]]:
        rows = self._db.query(
            "SELECT created_ts, target FROM actions WHERE status=? AND created_ts>?",
            (APPLIED_STATUS, since),
        )
        return [(r["created_ts"], r["target"]) for r in rows]

    def record_applied(self, action: RecoveryAction, now: Optional[float] = None) -> int:
        """Record an applied action (feeds the rate limit and cool-down)."""
        ts = self._clock() if now is None else now
        return self._db.insert("actions", {
            "incident_id": action.incident_id, "type": action.type, "target": action.target,
            "reason": action.reason, "status": APPLIED_STATUS, "attempt": action.attempt,
            "params_json": json.dumps(action.params), "created_ts": ts,
        })

    def _is_approved(self, action: RecoveryAction, now: float) -> bool:
        if action.id is None:
            return False
        row = self._db.query_one(
            "SELECT 1 AS ok FROM approvals WHERE action_id=? AND status='approved' "
            "AND (expires_ts IS NULL OR decided_ts IS NULL OR decided_ts<=expires_ts) LIMIT 1",
            (action.id,),
        )
        return row is not None

    # -- check -----------------------------------------------------------
    def check(
        self,
        action: RecoveryAction,
        container_labels_lookup: LabelsLookup,
        now: Optional[float] = None,
    ) -> GuardDecision:
        now = self._clock() if now is None else now
        cfg = self._config()
        decision = decide(
            action.type, action.target, container_labels_lookup(action.target),
            self._history(now - max(cfg.rate_limit_window, cfg.cool_down_seconds)),
            self._is_approved(action, now), now, cfg,
        )
        self._audit_decision(action, decision)
        return decision

    def _audit_decision(self, action: RecoveryAction, d: GuardDecision) -> None:
        event = {REFUSE: audit_events.ACTION_REFUSED, DEFER: audit_events.ACTION_DEFERRED,
                 DRY_RUN: audit_events.DRY_RUN_ACTION}.get(d.kind)
        if event is None:
            return
        payload: dict[str, Any] = {"type": action.type, "target": action.target, "reason": d.reason}
        if action.id is not None:
            payload["action_id"] = action.id
        if d.retry_after is not None:
            payload["retry_after"] = d.retry_after
        self._audit.append(event, incident_id=action.incident_id, payload=payload)
