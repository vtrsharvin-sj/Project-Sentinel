"""Fault_Injector: introduces and clears faults in the Demo_Environment.

Every request is checked against the ``sentinel.managed=true`` label before
anything is touched. Refusals and injections are written to the Audit_Log.

The Docker client and HTTP client are injected so tests can use fakes.
``docker_client`` follows the docker-py API (``containers.get/list/run``);
``http_client`` follows ``httpx.AsyncClient`` (``await post(url, json=...)``).
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any, Optional

from . import audit as audit_events
from .audit import AuditLog
from .db import Database
from .llm import redact

log = logging.getLogger(__name__)

# Where a fault request came from. "ai" means the operator injected a scenario that the AI
# authored from a free-text description (dashboard "Create your own problem").
SOURCES = ("manual", "ai")
NOTE_MAX_CHARS = 200
_NOTE_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+")


def clean_note(note: Any) -> Optional[str]:
    """Audit note: control characters removed, secrets redacted, at most 200 characters.

    Only a short summary of the scenario is kept, never the operator's full prompt text.
    """
    if note is None:
        return None
    text = _NOTE_CONTROL_RE.sub(" ", str(note))
    text = " ".join(redact(text).split())[:NOTE_MAX_CHARS].strip()
    return text or None


MANAGED_LABEL = "sentinel.managed"
REPLICA_LABEL = "sentinel.replica_of"   # set by the Executor on scale-out replicas
SCENARIOS = (
    "cpu_hog", "memory_hog", "latency", "crash", "database_failure", "bad_deployment",
)
HTTP_SCENARIOS = {"cpu_hog", "memory_hog", "latency", "crash"}
# Containers exposing the internal /_fault endpoint.
HTTP_FAULT_TARGETS = ("orders-api", "gateway")
DEFAULT_TARGETS = {
    "cpu_hog": "orders-api",
    "memory_hog": "orders-api",
    "latency": "orders-api",
    "crash": "orders-api",
    "database_failure": "postgres",
    "bad_deployment": "orders-api",
}
DEPLOY_SERVICE = "orders-api"
IMAGE_REPO = "orders-api"
BASELINE_TAG = "latest"
FAULTY_TAG = "faulty"
FAULT_PORT = 8000
APP_NETWORK = "sentinel-app"


def _networks_of(container: Any) -> list[str]:
    return list(((container.attrs.get("NetworkSettings") or {}).get("Networks")) or {})


class FaultError(Exception):
    """The fault request is invalid or could not be applied."""


class FaultRefused(FaultError):
    """The target is not a Managed_Service; nothing was changed."""


def _is_managed(container: Any) -> bool:
    labels = (container.attrs.get("Config") or {}).get("Labels") or getattr(container, "labels", {}) or {}
    return str(labels.get(MANAGED_LABEL, "")).lower() == "true"


def _image_ref(container: Any) -> str:
    return (container.attrs.get("Config") or {}).get("Image") or ""


def _tag_of(ref: str) -> str:
    last = ref.rsplit("/", 1)[-1]
    return last.rsplit(":", 1)[1] if ":" in last else "latest"


def _run_kwargs(container: Any, env_override: dict[str, str]) -> tuple[dict[str, Any], list[str]]:
    """Build containers.run() kwargs that preserve the container's configuration."""
    attrs = container.attrs
    cfg = attrs.get("Config") or {}
    host = attrs.get("HostConfig") or {}
    env: dict[str, str] = {}
    for item in cfg.get("Env") or []:
        k, _, v = item.partition("=")
        env[k] = v
    env.update(env_override)

    kwargs: dict[str, Any] = {
        "name": container.name,
        "detach": True,
        "labels": dict(cfg.get("Labels") or {}),
        "environment": env,
    }
    if host.get("Memory"):
        kwargs["mem_limit"] = host["Memory"]
    if host.get("NanoCpus"):
        kwargs["nano_cpus"] = host["NanoCpus"]
    policy = (host.get("RestartPolicy") or {}).get("Name")
    if policy:
        kwargs["restart_policy"] = {"Name": policy}
    hc = cfg.get("Healthcheck")
    if hc:
        kwargs["healthcheck"] = {k.lower() if k != "StartPeriod" else "start_period": v
                                 for k, v in hc.items()}
    networks = list((attrs.get("NetworkSettings") or {}).get("Networks") or {})
    if networks:
        kwargs["network"] = networks[0]
    return kwargs, networks[1:]


class FaultInjector:
    def __init__(
        self,
        docker_client: Any,
        http_client: Any,
        db: Database,
        audit: AuditLog,
        baseline_tag: str = BASELINE_TAG,
        faulty_tag: str = FAULTY_TAG,
    ) -> None:
        self.docker = docker_client
        self.http = http_client
        self.db = db
        self.audit = audit
        self.baseline_tag = baseline_tag
        self.faulty_tag = faulty_tag

    # -- public API ------------------------------------------------------
    async def inject(
        self,
        scenario: str,
        target: Optional[str] = None,
        params: Optional[dict[str, Any]] = None,
        operator: Optional[str] = None,
        source: str = "manual",
        note: Optional[str] = None,
    ) -> dict[str, Any]:
        params = dict(params or {})
        if scenario not in SCENARIOS:
            raise FaultError(f"unknown scenario {scenario!r}; expected one of {list(SCENARIOS)}")
        if source not in SOURCES:
            raise FaultError(f"unknown source {source!r}; expected one of {list(SOURCES)}")
        note = clean_note(note)
        target = target or DEFAULT_TARGETS[scenario]
        if scenario == "bad_deployment" and target != DEPLOY_SERVICE:
            raise FaultError("bad_deployment only applies to orders-api")
        if scenario in HTTP_SCENARIOS and target not in HTTP_FAULT_TARGETS:
            raise FaultError(f"{target} has no fault endpoint; use one of {list(HTTP_FAULT_TARGETS)}")

        container = await asyncio.to_thread(self._require_managed, target, scenario, operator, source, note)

        if scenario in HTTP_SCENARIOS:
            result = await self._post_fault(target, scenario, params)
        elif scenario == "database_failure":
            await asyncio.to_thread(container.stop)
            result = {"stopped": target}
        else:
            result = await asyncio.to_thread(self._bad_deployment, container)

        payload: dict[str, Any] = {"scenario": scenario, "target": target, "params": params,
                                   "result": result, "source": source}
        if note:
            payload["note"] = note
        self.audit.append(audit_events.FAULT_INJECTED, operator=operator, payload=payload)
        return {"scenario": scenario, "target": target, "source": source, **result}

    async def reset(self, operator: Optional[str] = None) -> dict[str, Any]:
        """Remove active faults and restore every managed container to baseline."""
        started, recreated, removed, reconnected = await asyncio.to_thread(self._restore_containers)
        cleared = []
        for name in HTTP_FAULT_TARGETS:
            try:
                await self._post_fault(name, "clear", {})
                cleared.append(name)
            except Exception as exc:  # container may still be starting; reset is best effort here
                log.warning("could not clear faults on %s: %s", name, exc)
        result = {"cleared": cleared, "started": started, "recreated": recreated,
                  "removed_replicas": removed, "reconnected": reconnected}
        self.audit.append(audit_events.FAULT_INJECTED, operator=operator,
                           payload={"scenario": "reset", "result": result})
        return result

    # -- internals -------------------------------------------------------
    def _require_managed(self, name: str, scenario: str, operator: Optional[str],
                         source: str = "manual", note: Optional[str] = None) -> Any:
        """Return the container or audit and raise FaultRefused."""
        reason = None
        container = None
        try:
            container = self.docker.containers.get(name)
        except Exception as exc:
            if type(exc).__name__ != "NotFound":
                raise
            reason = "container not found"
        if container is not None and not _is_managed(container):
            reason = f"container is not labelled {MANAGED_LABEL}=true"
        if reason:
            payload: dict[str, Any] = {"scenario": scenario, "target": name, "reason": reason,
                                       "source": source}
            if note:
                payload["note"] = note
            self.audit.append(audit_events.FAULT_REFUSED, operator=operator, payload=payload)
            raise FaultRefused(f"{name}: {reason}")
        return container

    async def _post_fault(self, target: str, kind: str, params: dict[str, Any]) -> dict[str, Any]:
        resp = await self.http.post(
            f"http://{target}:{FAULT_PORT}/_fault", json={"type": kind, **params}, timeout=10,
        )
        if resp.status_code >= 400:
            raise FaultError(f"{target} rejected fault {kind}: HTTP {resp.status_code}")
        return {"http_status": resp.status_code}

    def _recreate(self, container: Any, tag: str) -> Any:
        """Replace ``container`` with one from ``orders-api:<tag>``, keeping its configuration."""
        env = {"FAULTY": "1" if tag == self.faulty_tag else "0"}
        kwargs, extra_networks = _run_kwargs(container, env)
        name = container.name
        try:
            container.stop(timeout=10)
        except Exception as exc:
            log.debug("stop before recreate failed for %s: %s", name, exc)
        container.remove(force=True)
        new = self.docker.containers.run(f"{IMAGE_REPO}:{tag}", **kwargs)
        for net in extra_networks:
            self.docker.networks.get(net).connect(new)
        return new

    def _record_deployment(self, tag: str, previous: str, ts: float) -> None:
        self.db.insert("deployments", {
            "service": DEPLOY_SERVICE, "image_tag": tag, "previous_tag": previous, "ts": ts,
            "kind": "deploy",
        })

    def _bad_deployment(self, container: Any) -> dict[str, Any]:
        previous = _tag_of(_image_ref(container))
        started = time.time()  # the rollout begins here: dependents can fail while it is replaced
        self._recreate(container, self.faulty_tag)
        self._record_deployment(self.faulty_tag, previous, started)
        return {"image_tag": self.faulty_tag, "previous_tag": previous}

    def _restore_containers(self) -> tuple[list[str], list[str], list[str], list[str]]:
        started: list[str] = []
        recreated: list[str] = []
        removed: list[str] = []
        reconnected: list[str] = []
        containers = self.docker.containers.list(all=True, filters={"label": f"{MANAGED_LABEL}=true"})
        for c in containers:
            if not _is_managed(c):
                continue
            labels = (c.attrs.get("Config") or {}).get("Labels") or getattr(c, "labels", {}) or {}
            if REPLICA_LABEL in labels:
                # Scale-out replicas are created by the Executor; the baseline has none.
                try:
                    c.stop(timeout=10)
                except Exception as exc:
                    log.debug("stop before removing replica %s failed: %s", c.name, exc)
                c.remove(force=True)
                removed.append(c.name)
                continue
            # An Executor `isolate` disconnects the container from the app network; the
            # baseline has every managed service on it (live: gateway stayed isolated after a
            # reset, so its fault endpoint and its dependents were unreachable).
            if APP_NETWORK not in _networks_of(c):
                try:
                    self.docker.networks.get(APP_NETWORK).connect(c)
                    reconnected.append(c.name)
                except Exception as exc:  # noqa: BLE001
                    log.warning("could not reconnect %s to %s: %s", c.name, APP_NETWORK, exc)
                c.reload()
            if c.name == DEPLOY_SERVICE:
                tag = _tag_of(_image_ref(c))
                env = {i.partition("=")[0]: i.partition("=")[2]
                       for i in (c.attrs.get("Config") or {}).get("Env") or []}
                if tag != self.baseline_tag or env.get("FAULTY") == "1":
                    # Restoring the demo baseline is a fault reset, not a release. It is recorded
                    # as a 'deployment' event of kind 'restore' (never as a deployments row, so it
                    # is no rollback target) and the analyzer ignores it as a bad-deployment signal.
                    # Unlabelled it misled the Investigator into bad_deployment diagnoses live.
                    self._recreate(c, self.baseline_tag)
                    self.db.record_deployment_event(DEPLOY_SERVICE, self.baseline_tag, tag, "restore")
                    recreated.append(c.name)
                    continue
            c.reload()
            if c.status != "running":
                c.start()
                started.append(c.name)
        return started, recreated, removed, reconnected
