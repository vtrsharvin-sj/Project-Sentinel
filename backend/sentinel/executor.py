"""Executor: applies allowlisted recovery actions to managed Docker containers.

Every action first goes through ``Safeguards.check``. Only an ``allow`` decision reaches Docker,
and the executor re-checks the managed label on every container it touches (defence in depth).
Blocking docker-py calls run in worker threads via ``asyncio.to_thread``.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Collection, Optional

from . import audit as audit_events
from .audit import AuditLog
from .config import Settings
from .db import Database
from .models import RecoveryAction
from .safeguards import (ALLOW, DEFER, DRY_RUN, MANAGED_LABEL, NEEDS_APPROVAL, REFUSE, Safeguards)

log = logging.getLogger(__name__)

APP_NETWORK = "sentinel-app"
REPLICA_LABEL = "sentinel.replica_of"
COMPOSE_LABEL_PREFIX = "com.docker.compose."
RESTART_TIMEOUT = 10

# ActionResult.status values
EXECUTED = "executed"
FAILED = "failed"
REFUSED = "refused"
DEFERRED = "deferred"
NEEDS_APPROVAL_STATUS = "needs_approval"
DRY_RUN_STATUS = "dry_run"

_DECISION_STATUS = {REFUSE: REFUSED, DEFER: DEFERRED, NEEDS_APPROVAL: NEEDS_APPROVAL_STATUS,
                    DRY_RUN: DRY_RUN_STATUS}
_DEFAULT_SERVICES_YAML = Path(__file__).resolve().parents[2] / "config" / "services.yaml"


@dataclass
class ActionResult:
    status: str
    detail: str = ""
    duration: float = 0.0
    action_id: Optional[int] = None
    retry_after: Optional[float] = None
    before: Optional[dict[str, Any]] = None
    after: Optional[dict[str, Any]] = None

    @property
    def ok(self) -> bool:
        return self.status == EXECUTED


class ExecutorError(Exception):
    """An action could not be applied (reported as a ``failed`` result)."""


class _Refusal(Exception):
    """The executor itself refuses the action (bounds, label re-check)."""


def _is_managed(labels: Optional[dict[str, str]]) -> bool:
    return labels is not None and str(labels.get(MANAGED_LABEL, "")).lower() == "true"


def split_image(ref: str) -> tuple[str, str]:
    """Split ``repo[:tag]`` into (repository, tag); a missing tag means ``latest``."""
    ref = ref.split("@", 1)[0]
    head, sep, tag = ref.rpartition(":")
    if sep and "/" not in tag:
        return head, tag
    return ref, "latest"


def _default_scalable() -> set[str]:
    try:
        from .graph import DependencyGraph
        g = DependencyGraph.from_yaml(_DEFAULT_SERVICES_YAML)
        return {n for n in g.nodes if g.node(n).scalable}
    except Exception:  # noqa: BLE001
        log.warning("could not load scalable services; scaling disabled")
        return set()


class Executor:
    def __init__(self, docker_client: Any, db: Database, audit: AuditLog, safeguards: Safeguards,
                 settings: Settings, scalable_services: Optional[Collection[str]] = None) -> None:
        self._docker = docker_client
        self._db = db
        self._audit = audit
        self._safeguards = safeguards
        self._settings = settings
        self._scalable = set(scalable_services) if scalable_services is not None else _default_scalable()

    # -- public ----------------------------------------------------------
    async def apply(self, action: RecoveryAction) -> ActionResult:
        started = time.monotonic()
        decision = await asyncio.to_thread(self._safeguards.check, action, self.labels_lookup)
        if decision.kind != ALLOW:
            status = _DECISION_STATUS.get(decision.kind, REFUSED)
            if decision.kind == REFUSE and action.id is not None:
                await asyncio.to_thread(self._set_status, action.id, REFUSED)
            return ActionResult(status, decision.reason, time.monotonic() - started,
                                action.id, decision.retry_after)

        row_id = await asyncio.to_thread(self._begin, action)
        before: dict[str, Any] = {}
        try:
            before = await asyncio.to_thread(self._snapshot, action.target)
            handler = {"restart": self._restart, "scale": self._scale, "rollback": self._rollback,
                       "isolate": self._isolate}.get(action.type)
            if handler is None:
                raise _Refusal(f"action type '{action.type}' is not supported")
            detail = await asyncio.to_thread(handler, action)
            after = await asyncio.to_thread(self._snapshot, action.target)
            result = ActionResult(EXECUTED, detail, 0.0, row_id, before=before, after=after)
        except _Refusal as exc:
            result = ActionResult(REFUSED, str(exc), 0.0, row_id, before=before)
        except Exception as exc:  # noqa: BLE001
            log.exception("action %s on %s failed", action.type, action.target)
            result = ActionResult(FAILED, f"{type(exc).__name__}: {exc}", 0.0, row_id, before=before)
        result.duration = time.monotonic() - started
        await asyncio.to_thread(self._finish, action, row_id, result)
        return result

    # -- bookkeeping -----------------------------------------------------
    def _begin(self, action: RecoveryAction) -> int:
        """Record the application (rate limit / cool-down) and mark the action ``executing``."""
        applied_id = self._safeguards.record_applied(action)
        if action.id is None:
            row_id = applied_id
        else:
            row_id = action.id
            self._db.execute("DELETE FROM actions WHERE id=?", (applied_id,))  # keep a single row
        self._set_status(row_id, "executing")
        return row_id

    def _set_status(self, row_id: int, status: str) -> None:
        self._db.update("actions", row_id, {"status": status})

    def _finish(self, action: RecoveryAction, row_id: int, result: ActionResult) -> None:
        self._set_status(row_id, result.status if result.status in (EXECUTED, FAILED, REFUSED) else FAILED)
        payload = {"action_id": row_id, "type": action.type, "target": action.target,
                   "status": result.status, "detail": result.detail,
                   "duration": round(result.duration, 4),
                   "before": result.before, "after": result.after}
        if result.status == REFUSED:
            self._audit.append(audit_events.ACTION_REFUSED, incident_id=action.incident_id, payload=payload)
        else:
            self._audit.append(audit_events.ACTION_EXECUTED, incident_id=action.incident_id, payload=payload)

    # -- docker helpers (blocking) ---------------------------------------
    def labels_lookup(self, name: str) -> Optional[dict[str, str]]:
        try:
            return dict(self._docker.containers.get(name).labels or {})
        except Exception:  # noqa: BLE001  (NotFound or Docker error: treat as unmanaged)
            return None

    def _managed_container(self, name: str) -> Any:
        """Fetch a container and re-verify the managed label; refuse otherwise."""
        try:
            c = self._docker.containers.get(name)
        except Exception as exc:  # noqa: BLE001
            raise _Refusal(f"container '{name}' not found: {exc}") from None
        if not _is_managed(dict(c.labels or {})):
            raise _Refusal(f"container '{name}' is not labelled {MANAGED_LABEL}=true")
        return c

    def _replicas(self, service: str) -> list[Any]:
        found = self._docker.containers.list(all=True, filters={"label": f"{REPLICA_LABEL}={service}"})
        return [c for c in found if _is_managed(dict(c.labels or {}))]

    def _snapshot(self, name: str) -> dict[str, Any]:
        try:
            c = self._docker.containers.get(name)
        except Exception:  # noqa: BLE001
            return {"exists": False}
        attrs = c.attrs
        snap = {"exists": True, "image": attrs.get("Config", {}).get("Image"),
                "status": attrs.get("State", {}).get("Status"),
                "networks": sorted(attrs.get("NetworkSettings", {}).get("Networks", {}) or {}),
                "restart_count": attrs.get("RestartCount")}
        if self._is_primary(c, name):
            snap["replicas"] = 1 + len(self._replicas(name))
        return snap

    @staticmethod
    def _is_primary(c: Any, name: str) -> bool:
        return REPLICA_LABEL not in (c.labels or {})

    @staticmethod
    def _run_kwargs(c: Any) -> dict[str, Any]:
        attrs = c.attrs
        cfg, host = attrs.get("Config", {}), attrs.get("HostConfig", {})
        env = {}
        for item in cfg.get("Env") or []:
            k, _, v = item.partition("=")
            env[k] = v
        kwargs: dict[str, Any] = {
            "detach": True, "labels": dict(c.labels or {}), "environment": env,
            "mem_limit": host.get("Memory") or None, "nano_cpus": host.get("NanoCpus") or None,
        }
        policy = (host.get("RestartPolicy") or {}).get("Name")
        if policy:
            kwargs["restart_policy"] = {"Name": policy}
        hc = cfg.get("Healthcheck")
        if hc:
            kwargs["healthcheck"] = {k.lower() if k != "StartPeriod" else "start_period": v
                                     for k, v in hc.items() if v is not None}
        return kwargs

    @staticmethod
    def _networks(c: Any) -> list[str]:
        return list((c.attrs.get("NetworkSettings", {}).get("Networks") or {}))

    def _image_ref(self, c: Any) -> str:
        ref = c.attrs.get("Config", {}).get("Image")
        if ref:
            return ref
        tags = c.image.tags
        return tags[0] if tags else ""

    def _rollback_target(self, service: str) -> Optional[str]:
        """Tag to roll back to, reading the deployment history as an undo stack.

        A row that exactly undoes the one on top of the stack (A->B followed by B->A, which is
        what a rollback writes) cancels it. The target is the previous tag of the newest
        deployment still in effect. Using only the newest row would roll back a rollback and
        re-deploy the bad tag (seen live: orders-api:latest -> orders-api:faulty).
        """
        rows = self._db.query(
            "SELECT image_tag, previous_tag FROM deployments WHERE service=? ORDER BY ts, id", (service,))
        stack: list[dict[str, Any]] = []
        for r in rows:
            top = stack[-1] if stack else None
            if top and r["image_tag"] == top["previous_tag"] and r["previous_tag"] == top["image_tag"]:
                stack.pop()
            else:
                stack.append(r)
        return stack[-1]["previous_tag"] if stack else None

    def _image_env(self, ref: str) -> dict[str, str]:
        """ENV defaults baked into image ``ref`` ({} when the image cannot be inspected)."""
        try:
            items = (self._docker.images.get(ref).attrs.get("Config") or {}).get("Env") or []
        except Exception:  # noqa: BLE001  (image gone or Docker error: keep the full env)
            return {}
        return {k: v for k, _, v in (i.partition("=") for i in items)}

    def _create_like(self, source: Any, name: str, image: str, extra_labels: Optional[dict[str, str]] = None) -> Any:
        kwargs = self._run_kwargs(source)
        # A clone must not look like a Compose container: with com.docker.compose.* labels,
        # `docker compose up` counts it as an instance of the service and removes the surplus,
        # possibly the primary itself (seen on the live server). Compose also stamps
        # project/service/version on the images it builds and Docker merges image labels into
        # the container, so dropping the keys is not enough: they are overridden with "".
        kwargs["labels"] = {k: ("" if k.startswith(COMPOSE_LABEL_PREFIX) else v)
                            for k, v in kwargs["labels"].items()}
        if extra_labels:
            kwargs["labels"].update(extra_labels)
        nets = self._networks(source)
        new = self._docker.containers.run(image, name=name, network=nets[0] if nets else None, **kwargs)
        for extra in nets[1:]:
            self._docker.networks.get(extra).connect(new)
        return new

    # -- actions (blocking, run in threads) ------------------------------
    def _restart(self, action: RecoveryAction) -> str:
        c = self._managed_container(action.target)
        c.restart(timeout=RESTART_TIMEOUT)
        return f"restarted '{action.target}'"

    def _scale(self, action: RecoveryAction) -> str:
        service = action.target
        if service not in self._scalable:
            raise _Refusal(f"service '{service}' is not scalable")
        primary = self._managed_container(service)
        if not self._is_primary(primary, service):
            raise _Refusal(f"'{service}' is itself a replica and cannot be scaled")
        replicas = self._replicas(service)
        current = 1 + len(replicas)
        direction = str(action.params.get("direction", "up")).lower().removeprefix("scale_")
        if direction == "down":
            if current <= self._settings.min_replicas or not replicas:
                raise _Refusal(f"'{service}' is at the minimum of {self._settings.min_replicas} replicas")
            victim = max(replicas, key=lambda r: self._replica_index(r.name, service))
            victim.stop(timeout=RESTART_TIMEOUT)
            victim.remove(force=True)
            return f"scaled '{service}' down to {current - 1} replicas (removed {victim.name})"
        if direction != "up":
            raise _Refusal(f"unknown scale direction '{direction}'")
        if current >= self._settings.max_replicas:
            raise _Refusal(f"'{service}' is at the maximum of {self._settings.max_replicas} replicas")
        used = {self._replica_index(r.name, service) for r in replicas}
        n = next(i for i in range(2, len(used) + 3) if i not in used)
        name = f"{service}-{n}"
        self._create_like(primary, name, self._image_ref(primary), {REPLICA_LABEL: service})
        return f"scaled '{service}' up to {current + 1} replicas (started {name})"

    @staticmethod
    def _replica_index(name: str, service: str) -> int:
        suffix = name[len(service) + 1:] if name.startswith(service + "-") else ""
        return int(suffix) if suffix.isdigit() else 0

    def _rollback(self, action: RecoveryAction) -> str:
        service = action.target
        c = self._managed_container(service)
        previous = self._rollback_target(service)
        if not previous:
            raise ExecutorError(f"no previous image tag recorded for '{service}'")
        current_ref = self._image_ref(c)
        repo, current_tag = split_image(current_ref)
        if previous == current_tag:
            raise ExecutorError(f"'{service}' already runs tag '{previous}'")
        new_ref = f"{repo}:{previous}"
        old_kwargs, old_nets = self._run_kwargs(c), self._networks(c)
        # Config.Env mixes the image's ENV defaults with the run-time settings. Carrying the old
        # image's defaults into the target image would defeat the rollback (live: FAULTY=1 from
        # orders-api:faulty followed the container onto orders-api:latest), so only settings
        # that differ from the old image's own defaults are kept.
        image_defaults = self._image_env(current_ref)
        new_env = {k: v for k, v in old_kwargs["environment"].items() if image_defaults.get(k) != v}
        c.stop(timeout=RESTART_TIMEOUT)
        c.remove(force=True)
        try:
            self._docker.containers.run(new_ref, name=service, network=old_nets[0] if old_nets else None,
                                        **{**old_kwargs, "environment": new_env})
        except Exception:
            # best effort: put the previous container back so the service is not lost
            self._docker.containers.run(current_ref, name=service, network=old_nets[0] if old_nets else None,
                                        **old_kwargs)
            raise
        for extra in old_nets[1:]:
            self._docker.networks.get(extra).connect(self._docker.containers.get(service))
        self._db.insert("deployments", {"service": service, "image_tag": previous,
                                        "previous_tag": current_tag, "ts": time.time(),
                                        "kind": "rollback"})
        return f"rolled back '{service}' from {current_ref} to {new_ref}"

    def _isolate(self, action: RecoveryAction) -> str:
        c = self._managed_container(action.target)
        if APP_NETWORK not in self._networks(c):
            raise ExecutorError(f"'{action.target}' is not connected to '{APP_NETWORK}'")
        self._docker.networks.get(APP_NETWORK).disconnect(c)
        return f"disconnected '{action.target}' from '{APP_NETWORK}'"
