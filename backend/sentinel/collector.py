"""Collector: gathers metrics, health, app metrics, logs and state events.

Each cycle re-discovers containers labelled ``sentinel.managed=true``, collects
per-service data concurrently (blocking Docker calls run in worker threads) and
writes samples to ``metric_samples``. A failure for one service yields a
``collection_failure`` sample and never stops the others. New samples are
published to the callbacks in ``Collector.subscribers`` (sync or async).
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import time
from datetime import datetime, timezone
from typing import Any, Callable, Optional

from .db import Database
from .models import MetricSample

log = logging.getLogger(__name__)

MANAGED_LABEL = "sentinel.managed"
SERVICE_LABEL = "sentinel.service"
REPLICA_LABEL = "sentinel.replica_of"   # set by the Executor on scale-out replicas
HTTP_SERVICES = ("gateway", "orders-api")
SERVICE_PORT = 8000
HTTP_TIMEOUT = 3
MAX_LOG_LINES_PER_CYCLE = 200
MAX_LOG_MESSAGE = 2000

_SEVERITY_RE = re.compile(r"\b(CRITICAL|FATAL|ERROR|WARNING|WARN|INFO|DEBUG)\b", re.IGNORECASE)
_SEVERITY_MAP = {
    "critical": "error", "fatal": "error", "error": "error",
    "warning": "warn", "warn": "warn", "info": "info", "debug": "info",
}


def _image_tag(ref: str) -> str:
    last = ref.rsplit("/", 1)[-1]
    return last.rsplit(":", 1)[1] if ":" in last else "latest"


def parse_severity(message: str) -> str:
    """Map the first level word in a log line to error/warn/info (default info)."""
    m = _SEVERITY_RE.search(message)
    return _SEVERITY_MAP[m.group(1).lower()] if m else "info"


def cpu_percent(stats: dict[str, Any]) -> float:
    """CPU % from docker stats deltas, 100 per fully used core."""
    cpu = stats.get("cpu_stats") or {}
    pre = stats.get("precpu_stats") or {}
    cpu_delta = (cpu.get("cpu_usage") or {}).get("total_usage", 0) - (pre.get("cpu_usage") or {}).get("total_usage", 0)
    sys_delta = (cpu.get("system_cpu_usage") or 0) - (pre.get("system_cpu_usage") or 0)
    if cpu_delta <= 0 or sys_delta <= 0:
        return 0.0
    cpus = cpu.get("online_cpus") or len((cpu.get("cpu_usage") or {}).get("percpu_usage") or []) or 1
    return (cpu_delta / sys_delta) * cpus * 100.0


def memory_usage(stats: dict[str, Any]) -> tuple[float, float]:
    """(bytes used excluding page cache, percent of limit)."""
    mem = stats.get("memory_stats") or {}
    usage = mem.get("usage", 0) or 0
    inner = mem.get("stats") or {}
    cache = inner.get("inactive_file", inner.get("total_inactive_file", inner.get("cache", 0))) or 0
    used = max(0, usage - cache)
    limit = mem.get("limit") or 0
    return float(used), (used / limit * 100.0 if limit else 0.0)


def network_io(stats: dict[str, Any]) -> tuple[float, float]:
    nets = stats.get("networks") or {}
    return (float(sum(n.get("rx_bytes", 0) for n in nets.values())),
            float(sum(n.get("tx_bytes", 0) for n in nets.values())))


def _parse_log_line(line: str) -> tuple[Optional[float], str]:
    """Split ``2024-01-01T00:00:00.123456789Z message`` into (epoch, message)."""
    stamp, _, rest = line.partition(" ")
    if stamp.endswith("Z") and "T" in stamp:
        base, _, frac = stamp[:-1].partition(".")
        try:
            dt = datetime.strptime(base, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
            return dt.timestamp() + (float("0." + frac) if frac.isdigit() else 0.0), rest
        except ValueError:
            pass
    return None, line


class Collector:
    def __init__(self, docker_client: Any, http_client: Any, db: Database, settings: Any,
                 clock: Callable[[], float] = time.time) -> None:
        self.docker = docker_client
        self.http = http_client
        self.db = db
        self.settings = settings
        self.clock = clock
        self.subscribers: list[Callable[[list[MetricSample]], Any]] = []
        self._known: dict[str, dict[str, Any]] = {}   # service -> {status, restart_count}
        self._log_cursor: dict[str, float] = {}       # service -> last stored log ts
        self._req_counts: dict[str, tuple[float, float]] = {}  # service -> (requests, errors)
        self._image_tags: dict[str, str] = {}          # service -> last seen image tag
        self._pending_deploys: dict[str, tuple[float, str, str]] = {}  # service -> (ts, previous, tag)
        self._stop = asyncio.Event()

    def subscribe(self, callback: Callable[[list[MetricSample]], Any]) -> None:
        self.subscribers.append(callback)

    def stop(self) -> None:
        self._stop.set()

    # -- loop ----------------------------------------------------------
    async def run(self) -> None:
        interval = float(self.settings.collect_interval)
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                await self.collect_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("collection cycle failed")
            delay = max(0.0, interval - (time.monotonic() - started))
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=delay)
            except asyncio.TimeoutError:
                pass

    async def collect_once(self) -> list[MetricSample]:
        now = self.clock()
        samples: list[MetricSample] = []
        try:
            containers = await asyncio.to_thread(self._discover)
        except Exception as exc:
            log.warning("container discovery failed: %s", exc)
            targets = list(self._known) or ["docker"]
            samples = [MetricSample(ts=now, service=s, metric="collection_failure", value=1.0) for s in targets]
            await self._store_and_publish(samples)
            return samples

        # Scale-out replicas copy the primary's labels (same sentinel.service). Collect the
        # service from its primary container, never from whichever replica Docker lists last.
        by_service: dict[str, Any] = {}
        for c in containers:
            name = self._service_name(c)
            current = by_service.get(name)
            if current is None or (self._is_replica(current) and not self._is_replica(c)):
                by_service[name] = c
        results = await asyncio.gather(
            *(self._collect_service(name, c, now) for name, c in by_service.items()),
            return_exceptions=True,
        )
        for (name, _), res in zip(by_service.items(), results):
            if isinstance(res, BaseException):
                log.warning("collection for %s failed: %s", name, res)
                samples.append(MetricSample(ts=now, service=name, metric="collection_failure", value=1.0))
            else:
                samples.extend(res)

        # Services that were known but vanished (removed or recreated mid-cycle).
        for name in list(self._known):
            if name not in by_service:
                prev = self._known.pop(name)
                if prev.get("status") != "missing":
                    self._record_event(now, name, "container_state_change",
                                       {"from": prev.get("status"), "to": "missing"})
                self._known[name] = {"status": "missing", "restart_count": prev.get("restart_count", 0)}
                samples.append(MetricSample(ts=now, service=name, metric="container_up", value=0.0))
                samples.append(MetricSample(ts=now, service=name, metric="health_ok", value=0.0))

        await self._store_and_publish(samples)
        return samples

    # -- discovery -------------------------------------------------------
    def _discover(self) -> list[Any]:
        return list(self.docker.containers.list(all=True, filters={"label": f"{MANAGED_LABEL}=true"}))

    @staticmethod
    def _is_replica(container: Any) -> bool:
        return REPLICA_LABEL in (getattr(container, "labels", None) or {})

    @staticmethod
    def _service_name(container: Any) -> str:
        labels = getattr(container, "labels", None) or {}
        return labels.get(SERVICE_LABEL) or str(container.name).lstrip("/")

    # -- per service -----------------------------------------------------
    async def _collect_service(self, name: str, container: Any, now: float) -> list[MetricSample]:
        samples: list[MetricSample] = []

        def add(metric: str, value: float) -> None:
            samples.append(MetricSample(ts=now, service=name, metric=metric, value=float(value)))

        def fail() -> None:
            if not any(s.metric == "collection_failure" for s in samples):
                add("collection_failure", 1.0)

        try:
            info = await asyncio.to_thread(self._inspect, container)
        except Exception as exc:
            log.warning("inspect %s failed: %s", name, exc)
            add("collection_failure", 1.0)
            return samples

        status, restarts, health = info["status"], info["restart_count"], info["health"]
        running = status == "running"
        self._track_state(now, name, status, restarts)
        self._track_image(now, name, info.get("image"))
        add("container_up", 1.0 if running else 0.0)
        add("restart_count", restarts)

        if not running:
            add("health_ok", 0.0)
            return samples

        # docker stats
        try:
            stats = await asyncio.to_thread(container.stats, stream=False)
            add("cpu_percent", cpu_percent(stats))
            used, pct = memory_usage(stats)
            add("memory_bytes", used)
            add("memory_percent", pct)
            rx, tx = network_io(stats)
            add("net_rx_bytes", rx)
            add("net_tx_bytes", tx)
        except Exception as exc:
            log.warning("stats for %s failed: %s", name, exc)
            fail()

        # health check
        if name in HTTP_SERVICES:
            try:
                resp = await self.http.get(f"http://{name}:{SERVICE_PORT}/health", timeout=HTTP_TIMEOUT)
                add("health_ok", 1.0 if resp.status_code == 200 else 0.0)
            except Exception as exc:
                log.debug("health check %s failed: %s", name, exc)
                add("health_ok", 0.0)
        else:
            add("health_ok", 0.0 if health in ("unhealthy",) else 1.0)

        # application metrics
        if name in HTTP_SERVICES:
            try:
                resp = await self.http.get(f"http://{name}:{SERVICE_PORT}/metrics", timeout=HTTP_TIMEOUT)
                if resp.status_code != 200:
                    raise RuntimeError(f"HTTP {resp.status_code}")
                for metric, value in self._app_metrics(name, resp.json()).items():
                    add(metric, value)
            except Exception as exc:
                log.warning("metrics for %s failed: %s", name, exc)
                fail()

        # logs
        try:
            await self._collect_logs(name, container, now)
        except Exception as exc:
            log.warning("logs for %s failed: %s", name, exc)
            fail()
        return samples

    @staticmethod
    def _inspect(container: Any) -> dict[str, Any]:
        container.reload()
        attrs = container.attrs or {}
        state = attrs.get("State") or {}
        return {
            "status": state.get("Status") or getattr(container, "status", "unknown"),
            "restart_count": int(attrs.get("RestartCount", 0) or 0),
            "health": (state.get("Health") or {}).get("Status"),
            "image": (attrs.get("Config") or {}).get("Image"),
        }

    def _app_metrics(self, name: str, body: dict[str, Any]) -> dict[str, float]:
        count = float(body.get("request_count", 0) or 0)
        errors = float(body.get("error_count", 0) or 0)
        if "error_rate" in body:
            error_rate = float(body["error_rate"])
        else:
            prev_count, prev_err = self._req_counts.get(name, (0.0, 0.0))
            d_count, d_err = count - prev_count, errors - prev_err
            if d_count < 0 or d_err < 0:  # counter reset after restart
                d_count, d_err = count, errors
            error_rate = d_err / d_count if d_count > 0 else 0.0
        self._req_counts[name] = (count, errors)
        return {
            "request_rate": float(body.get("request_rate", 0) or 0),
            "error_rate": min(1.0, max(0.0, error_rate)),
            "p95_latency_ms": float(body.get("p95_latency_ms", 0) or 0),
            "request_count": count,
        }

    # -- logs ------------------------------------------------------------
    async def _collect_logs(self, name: str, container: Any, now: float) -> None:
        cursor = self._log_cursor.get(name)
        since = int(cursor) if cursor is not None else int(now - self.settings.collect_interval)
        raw = await asyncio.to_thread(container.logs, since=since, timestamps=True)
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
        rows: list[tuple[float, str, str, str]] = []
        newest = cursor
        for line in text.splitlines():
            line = line.rstrip()
            if not line:
                continue
            ts, message = _parse_log_line(line)
            ts = now if ts is None else ts
            if cursor is not None and ts <= cursor:
                continue
            rows.append((ts, name, parse_severity(message), message[:MAX_LOG_MESSAGE]))
            newest = ts if newest is None else max(newest, ts)
        rows = rows[-MAX_LOG_LINES_PER_CYCLE:]
        if rows:
            await self.db.run(self.db.executemany,
                              "INSERT INTO log_lines (ts, service, severity, message) VALUES (?,?,?,?)", rows)
        self._log_cursor[name] = newest if newest is not None else now

    # -- events ----------------------------------------------------------
    def _track_state(self, now: float, name: str, status: str, restarts: int) -> None:
        prev = self._known.get(name)
        if prev is None:
            self._record_event(now, name, "container_discovered", {"status": status})
        else:
            if prev["status"] != status:
                self._record_event(now, name, "container_state_change", {"from": prev["status"], "to": status})
            if restarts > prev["restart_count"]:
                self._record_event(now, name, "container_restart",
                                   {"restart_count": restarts, "previous": prev["restart_count"]})
        self._known[name] = {"status": status, "restart_count": restarts}

    def _track_image(self, now: float, name: str, ref: Optional[str]) -> None:
        """Record a 'deployment' event (kind 'deploy') when a service's image tag changes unseen.

        Changes made by Sentinel itself (fault injection, rollback, baseline restore) already write
        their own event, so a detected change is confirmed one cycle later and dropped when an
        event for that tag exists. That keeps it to exactly one event per deployment.
        """
        if not ref:
            return
        tag = _image_tag(ref)
        pend = self._pending_deploys.pop(name, None)
        if pend is not None and pend[0] < now:
            self._confirm_deploy(name, *pend)
        elif pend is not None:
            self._pending_deploys[name] = pend
        prev = self._image_tags.get(name)
        self._image_tags[name] = tag
        if prev is not None and prev != tag:
            old = self._pending_deploys.get(name)
            if old is not None:  # two changes within one cycle: keep the first start tag
                self._pending_deploys[name] = (old[0], old[1], tag)
            else:
                self._pending_deploys[name] = (now, prev, tag)

    def _confirm_deploy(self, name: str, ts: float, previous: str, tag: str) -> None:
        try:
            rows = self.db.query(
                "SELECT detail FROM events WHERE type='deployment' AND service=? AND ts>=?", (name, ts - 120))
            for r in rows:
                try:
                    if (json.loads(r["detail"] or "{}") or {}).get("image_tag") == tag:
                        return
                except ValueError:
                    continue
            self.db.record_deployment_event(name, tag, previous, "deploy", ts)
        except Exception as exc:  # noqa: BLE001
            log.warning("deployment event write failed: %s", exc)

    def _record_event(self, ts: float, service: str, type_: str, detail: Any) -> None:
        try:
            self.db.insert_event(ts, service, type_, detail)
        except Exception as exc:
            log.warning("event write failed: %s", exc)

    # -- output ----------------------------------------------------------
    async def _store_and_publish(self, samples: list[MetricSample]) -> None:
        if not samples:
            return
        await self.db.run(self.db.insert_metric_samples, [(s.ts, s.service, s.metric, s.value) for s in samples])
        for cb in list(self.subscribers):
            try:
                result = cb(samples)
                if inspect.isawaitable(result):
                    await result
            except Exception:
                log.exception("collector subscriber failed")
