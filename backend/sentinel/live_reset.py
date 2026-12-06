"""Return the live stack to a quiet, healthy baseline (``scripts/reset_live.sh``).

Runs INSIDE the backend container (``python -m sentinel.live_reset``) with the same database and
Docker socket as the running backend, the same way ``python -m sentinel.demo --in-process`` does.
Everything goes through the backend's own code paths and nothing is deleted:

1. pending approvals are cancelled (``ApprovalService.cancel``) and their planned actions marked
   cancelled, each with an audit entry, so no stale request can be approved and executed later;
2. ``FaultInjector.reset``: faults cleared, orders-api back on the baseline tag with ``FAULTY=0``,
   scale replicas removed, isolated containers reconnected, stopped containers started;
3. the live pipeline gets a short time to finish incidents that are still in flight;
4. an incident that is still unfinished is closed when it is ``open`` with every alert cleared
   (``Correlator.close_if_cleared``), otherwise escalated without running its plan
   (``IncidentPipeline.escalate_unfinished``);
5. every escalated incident that nobody acknowledged gets an ``escalation_ack`` audit entry from
   the operator ``live-reset``, the same entry ``POST /api/incidents/{id}/ack`` writes.

The final report lists what is still not quiet (open incidents, pending approvals, containers off
the baseline). Exit code 0 only when nothing is.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
import time
from typing import Any, Awaitable, Callable, Optional, Sequence

from . import audit as audit_events
from .faults import (APP_NETWORK, DEPLOY_SERVICE, MANAGED_LABEL, REPLICA_LABEL, _image_ref, _is_managed,
                     _networks_of, _tag_of)

log = logging.getLogger(__name__)

OPERATOR = "live-reset"
ESCALATION_ACK = "escalation_ack"  # same value as api.ESCALATION_ACK
TERMINAL = ("resolved", "escalated")
CANCELLABLE_ACTIONS = ("planned", "awaiting_approval", "approved", "deferred")


def open_incident_ids(db: Any) -> list[int]:
    rows = db.query("SELECT id FROM incidents WHERE state NOT IN ('resolved','escalated') ORDER BY id")
    return [int(r["id"]) for r in rows]


def unacknowledged_escalations(db: Any) -> list[int]:
    """Escalated incidents without an ``escalation_ack`` audit entry."""
    rows = db.query(
        "SELECT i.id AS id FROM incidents i WHERE i.state='escalated' AND NOT EXISTS "
        "(SELECT 1 FROM audit_log a WHERE a.incident_id=i.id AND a.type=?) ORDER BY i.id",
        (ESCALATION_ACK,))
    return [int(r["id"]) for r in rows]


def cancel_pending_approvals(c: Any, operator: str = OPERATOR) -> list[int]:
    """Cancel every pending approval and the action behind it. Returns the approval ids."""
    cancelled: list[int] = []
    for a in c.approvals.list_pending():
        try:
            c.approvals.cancel(a.id)
        except Exception:  # noqa: BLE001  (decided or expired concurrently)
            log.debug("cancel of approval %s failed", a.id, exc_info=True)
            continue
        if a.action_id is not None:
            c.db.execute("UPDATE actions SET status='cancelled' WHERE id=? AND status IN "
                         "('planned','awaiting_approval','approved','deferred')", (a.action_id,))
        c.audit.append(audit_events.CONFIG_CHANGE, incident_id=a.incident_id, operator=operator,
                       payload={"live_reset": "approval_cancelled", "approval_id": a.id,
                                "action_id": a.action_id})
        cancelled.append(a.id)
    return cancelled


def acknowledge_escalations(c: Any, operator: str = OPERATOR) -> list[int]:
    acked: list[int] = []
    for iid in unacknowledged_escalations(c.db):
        c.audit.append(ESCALATION_ACK, incident_id=iid, operator=operator,
                       payload={"incident_id": iid, "note": "acknowledged by the live reset"})
        acked.append(iid)
    return acked


async def settle_incidents(c: Any, operator: str = OPERATOR, wait: float = 60.0, poll: float = 3.0,
                           sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
                           clock: Callable[[], float] = time.time) -> dict[str, list[int]]:
    """Let the live pipeline finish in-flight incidents, then close or escalate what is left."""
    deadline = clock() + wait
    while open_incident_ids(c.db) and clock() < deadline:
        await sleep(poll)
    closed: list[int] = []
    escalated: list[int] = []
    for iid in open_incident_ids(c.db):
        row = c.db.get("incidents", iid)
        uncleared = c.db.query_one(
            "SELECT COUNT(*) AS n FROM alerts WHERE incident_id=? AND state!='cleared'", (iid,))["n"]
        if row["state"] == "open" and uncleared == 0 and c.correlator is not None:
            if c.correlator.close_if_cleared(iid).state == "resolved":
                closed.append(iid)
                continue
        await c.pipeline.escalate_unfinished(iid, f"closed by the live reset ({operator}); needs Operator review")
        escalated.append(iid)
    return {"closed": closed, "escalated": escalated}


def baseline_problems(c: Any) -> list[str]:
    """What is not at the demo baseline: tag, FAULTY, replicas, network, running state."""
    problems: list[str] = []
    docker = c.faults.docker
    baseline_tag = c.faults.baseline_tag
    for ct in docker.containers.list(all=True, filters={"label": f"{MANAGED_LABEL}=true"}):
        if not _is_managed(ct):
            continue
        labels = (ct.attrs.get("Config") or {}).get("Labels") or {}
        if REPLICA_LABEL in labels:
            problems.append(f"{ct.name}: scale replica still present")
            continue
        if APP_NETWORK not in _networks_of(ct):
            problems.append(f"{ct.name}: not on {APP_NETWORK}")
        if ct.status != "running":
            problems.append(f"{ct.name}: status {ct.status}")
        if ct.name == DEPLOY_SERVICE:
            env = {i.partition("=")[0]: i.partition("=")[2] for i in (ct.attrs.get("Config") or {}).get("Env") or []}
            if _tag_of(_image_ref(ct)) != baseline_tag:
                problems.append(f"{ct.name}: image tag {_tag_of(_image_ref(ct))}, expected {baseline_tag}")
            if env.get("FAULTY") != "0":
                problems.append(f"{ct.name}: FAULTY={env.get('FAULTY')}")
    return problems


async def reset_live(c: Any, operator: str = OPERATOR, wait: float = 60.0,
                     sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
                     clock: Callable[[], float] = time.time) -> dict[str, Any]:
    report: dict[str, Any] = {}
    report["approvals_cancelled"] = cancel_pending_approvals(c, operator)
    report["faults_reset"] = await c.faults.reset(operator=operator)
    report["incidents"] = await settle_incidents(c, operator, wait=wait, sleep=sleep, clock=clock)
    # Cancelling the approvals can let a worker escalate its incident while we wait, and a worker may
    # ask for a new approval before it does: look once more before acknowledging.
    report["approvals_cancelled"] += cancel_pending_approvals(c, operator)
    report["escalations_acknowledged"] = acknowledge_escalations(c, operator)
    report["remaining"] = {
        "open_incidents": open_incident_ids(c.db),
        "pending_approvals": [a.id for a in c.approvals.list_pending()],
        "baseline_problems": baseline_problems(c),
    }
    report["quiet"] = not any(report["remaining"].values())
    c.audit.append(audit_events.CONFIG_CHANGE, operator=operator, payload={
        "live_reset": "done", "quiet": report["quiet"],
        "approvals_cancelled": report["approvals_cancelled"],
        "incidents_closed": report["incidents"]["closed"],
        "incidents_escalated": report["incidents"]["escalated"],
        "escalations_acknowledged": len(report["escalations_acknowledged"])})
    return report


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m sentinel.live_reset", description=__doc__.split("\n\n")[0])
    ap.add_argument("--wait", type=float, default=60.0,
                    help="seconds the live pipeline gets to finish in-flight incidents (default 60)")
    args = ap.parse_args(argv)
    from .config import load_settings
    from .main import build_container

    async def run() -> dict[str, Any]:
        # built inside the loop so the HTTP client belongs to it (same as the other in-process tools)
        container = build_container(load_settings(os.environ.get("SENTINEL_ENV_FILE", ".env"), env=os.environ))
        return await reset_live(container, wait=args.wait)

    report = asyncio.run(run())
    print(json.dumps(report, indent=2, default=str))
    return 0 if report["quiet"] else 1


if __name__ == "__main__":
    sys.exit(main())
