"""Application startup: component wiring, background tasks and the uvicorn entrypoint.

``build_container(settings)`` constructs every component with real dependencies (or injected
fakes in tests) and returns the ``AppContainer`` used by ``api.create_app``. ``create_main_app``
adds a ``Runtime`` to the FastAPI lifespan that starts and cancels the background tasks:

* collector loop (or, without a Docker socket, a reconnect loop that keeps the API up),
* detector wiring, log analyzer, predictor, autoscaler, SLO and retention ticks (all driven by
  ``IncidentPipeline.start``),
* approval expiry loop,
* LLM model discovery (a failure switches to rule-based mode and logs a warning).

Environment: ``SENTINEL_DB_PATH`` (default ``./sentinel.db``), ``SENTINEL_CONFIG_DIR`` (default
``./config``, then the repository ``config`` directory), ``SENTINEL_ENV_FILE`` (default ``.env``),
``SENTINEL_HOST``/``SENTINEL_PORT`` (``PORT`` also accepted; default ``0.0.0.0:8000``).

``uvicorn sentinel.main:app`` works: ``app`` is built on first access, not at import time.
"""
from __future__ import annotations

import asyncio
import importlib
import importlib.util
import inspect
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping, Optional

import yaml

from .api import AppContainer, create_app
from .approvals import ApprovalService
from .audit import AuditLog
from .autoscaler import Autoscaler
from .collector import Collector
from .config import Settings, load_settings
from .copilot import Copilot
from .correlator import Correlator
from .cost import CostOptimizer
from .db import Database
from .detector import Detector
from .executor import Executor
from .faults import FaultInjector
from .graph import DependencyGraph
from .investigator import Investigator
from .knowledge import KnowledgeBase
from .llm import LLMClient
from .log_analyzer import LogAnalyzer
from .notifier import Notifier
from .pipeline import IncidentPipeline
from .planner import Planner
from .postmortem import PostmortemService
from .predictor import Predictor
from .safeguards import Safeguards
from .sandbox import install_sandbox
from .slo import SloEngine
from .value import ValueCalculator
from .verifier import Verifier

log = logging.getLogger("sentinel.main")

DEFAULT_DB_PATH = "./sentinel.db"
DEFAULT_PORT = 8000
DEFAULT_HOST = "0.0.0.0"
REPO_CONFIG_DIR = Path(__file__).resolve().parents[2] / "config"
DOCKER_RECONNECT_SECONDS = 15.0
LLM_RETRY_SECONDS = 60.0
APPROVAL_EXPIRY_SECONDS = 5.0
HTTP_TIMEOUT_SECONDS = 5.0

_UNSET: Any = object()


# ======================================================================= degraded Docker
class DockerUnavailable(RuntimeError):
    """Raised by every operation of the stand-in client used when Docker cannot be reached."""


class _UnavailableContainers:
    def __init__(self, reason: str) -> None:
        self._reason = reason

    def _fail(self, *_: Any, **__: Any) -> Any:
        raise DockerUnavailable(self._reason)

    list = get = run = create = _fail


class UnavailableDocker:
    """Docker client stand-in: ``ping`` and every container operation raise ``DockerUnavailable``.

    ``/api/health`` reports ``docker: error`` through ``ping`` while the API stays up.
    """

    unavailable = True

    def __init__(self, reason: str = "docker is not available") -> None:
        self.reason = reason
        self.containers = _UnavailableContainers(reason)

    def ping(self) -> bool:
        raise DockerUnavailable(self.reason)

    def close(self) -> None:
        return None


def is_degraded_docker(client: Any) -> bool:
    return bool(getattr(client, "unavailable", False))


def connect_docker() -> Any:
    """Connect to Docker from the environment/socket; raises when it is unreachable."""
    import docker  # imported lazily: the SDK is optional at import time

    client = docker.from_env()
    client.ping()
    return client


def connect_docker_or_degrade() -> Any:
    try:
        return connect_docker()
    except Exception as exc:  # noqa: BLE001
        reason = f"{type(exc).__name__}: {str(exc)[:200]}"
        log.warning("Docker is not available (%s); monitoring is degraded and the API stays up", reason)
        return UnavailableDocker(reason)


# ======================================================================= configuration helpers
def resolve_config_dir(env: Mapping[str, str]) -> Path:
    configured = env.get("SENTINEL_CONFIG_DIR")
    if configured:
        return Path(configured)
    local = Path("config")
    return local if (local / "services.yaml").is_file() else REPO_CONFIG_DIR


def load_resource_limits(path: Path) -> dict[str, dict[str, float]]:
    """``limits`` of every service in services.yaml (cpu_percent, memory_bytes) for the Cost_Optimizer."""
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except (OSError, yaml.YAMLError) as exc:
        log.warning("could not read resource limits from %s: %s", path, exc)
        return {}
    out: dict[str, dict[str, float]] = {}
    for name, spec in (data.get("services") or {}).items():
        limits = (spec or {}).get("limits") or {}
        clean = {k: float(v) for k, v in limits.items() if isinstance(v, (int, float)) and v > 0}
        if clean:
            out[name] = clean
    return out


def _attach_demo_runner(container: AppContainer) -> None:
    """Create the guided-demo ``DemoRunner`` from the container's components."""
    from .demo import DemoRunner

    try:
        container.demo_runner = DemoRunner(
            faults=container.faults, db=container.db, audit=container.audit,
            settings=container.settings, llm=container.llm, approvals=container.approvals,
            pipeline=container.pipeline)
    except Exception:  # noqa: BLE001
        log.exception("demo runner could not be created; the demo endpoints stay unavailable")

# ======================================================================= container
def build_container(
    settings: Settings,
    *,
    env: Optional[Mapping[str, str]] = None,
    docker_client: Any = _UNSET,
    http_client: Any = None,
    llm: Any = None,
    db: Optional[Database] = None,
    db_path: Optional[str] = None,
    config_dir: Optional[str | Path] = None,
    docker_connector: Optional[Callable[[], Any]] = None,
) -> AppContainer:
    """Construct every component. Missing Docker or LLM never raises: they degrade."""
    env = os.environ if env is None else env
    closers: list[Callable[[], Any]] = []

    cfg_dir = Path(config_dir) if config_dir is not None else resolve_config_dir(env)
    services_yaml = cfg_dir / "services.yaml"
    graph = DependencyGraph.from_yaml(services_yaml)
    limits = load_resource_limits(services_yaml)

    if db is None:
        db = Database(db_path or env.get("SENTINEL_DB_PATH") or DEFAULT_DB_PATH)
        closers.append(db.close)
    audit = AuditLog(db)

    if docker_client is _UNSET:
        docker_client = connect_docker_or_degrade() if docker_connector is None else _try(docker_connector)
        closers.append(lambda: getattr(docker_client, "close", lambda: None)())
    if http_client is None:
        import httpx

        http_client = httpx.AsyncClient(timeout=HTTP_TIMEOUT_SECONDS)
        closers.append(http_client.aclose)

    if llm is None:
        llm = LLMClient(settings, audit)
    if not getattr(llm, "has_credentials", True):
        log.warning("LLM credentials are missing: starting in rule-based mode")

    knowledge = KnowledgeBase(db)
    collector = Collector(docker_client, http_client, db, settings)
    detector = Detector(db, settings)
    correlator = Correlator(db, graph)
    log_analyzer = LogAnalyzer(db, settings)
    predictor = Predictor(db, settings)
    autoscaler = Autoscaler(db, settings, graph)
    slo = SloEngine(db, settings)
    cost = CostOptimizer(db, settings, limits)
    value = ValueCalculator(db, settings)
    notifier = Notifier(settings, audit, http_client)
    safeguards = Safeguards(db, audit, settings)
    scalable = {n for n in graph.nodes if graph.node(n).scalable}
    executor = Executor(docker_client, db, audit, safeguards, settings, scalable_services=scalable)
    approvals = ApprovalService(db, audit, settings)
    investigator = Investigator(db, audit, llm, knowledge=knowledge, log_analyzer=log_analyzer,
                                graph=graph, settings=settings)
    planner = Planner(llm, knowledge=knowledge, graph=graph, audit=audit, settings=settings)
    verifier = Verifier(db, detector, None, audit, settings)
    postmortem = PostmortemService(llm, db, audit)
    postmortem.attach()
    pipeline = IncidentPipeline(
        db=db, audit=audit, settings=settings, graph=graph, planner=planner, executor=executor,
        safeguards=safeguards, approvals=approvals, verifier=verifier, knowledge=knowledge,
        investigator=investigator, correlator=correlator, notifier=notifier, postmortem=postmortem,
        detector=detector, collector=collector, predictor=predictor, autoscaler=autoscaler,
        slo=slo, log_analyzer=log_analyzer)
    copilot = Copilot(llm, db, audit, knowledge, graph=graph)
    faults = FaultInjector(docker_client, http_client, db, audit)

    container = AppContainer(
        settings=settings, db=db, audit=audit, graph=graph, collector=collector, detector=detector,
        predictor=predictor, log_analyzer=log_analyzer, correlator=correlator,
        investigator=investigator, planner=planner, safeguards=safeguards, executor=executor,
        approvals=approvals, verifier=verifier, knowledge=knowledge, pipeline=pipeline, llm=llm,
        notifier=notifier, faults=faults, autoscaler=autoscaler, cost=cost, slo=slo, value=value,
        postmortem=postmortem, copilot=copilot, docker_client=docker_client)
    container.http_client = http_client  # type: ignore[attr-defined]
    container.resource_limits = limits  # type: ignore[attr-defined]
    container.closers = closers  # type: ignore[attr-defined]
    container.docker_connector = docker_connector or connect_docker  # type: ignore[attr-defined]
    _attach_demo_runner(container)
    return container


def _try(connector: Callable[[], Any]) -> Any:
    try:
        return connector()
    except Exception as exc:  # noqa: BLE001
        log.warning("Docker is not available (%s); monitoring is degraded", exc)
        return UnavailableDocker(str(exc))


# ======================================================================= runtime
def _discovery_ok(llm: Any) -> bool:
    discovered = getattr(llm, "_discovered", None)
    if discovered is not None:
        return bool(discovered)
    return not (llm.status().get("last_error") if hasattr(llm, "status") else None)


class Runtime:
    """Owns the background tasks of one running application."""

    def __init__(self, container: AppContainer, *,
                 docker_reconnect_seconds: float = DOCKER_RECONNECT_SECONDS,
                 llm_retry_seconds: float = LLM_RETRY_SECONDS,
                 approval_expiry_seconds: float = APPROVAL_EXPIRY_SECONDS) -> None:
        self.c = container
        self.docker_reconnect_seconds = docker_reconnect_seconds
        self.llm_retry_seconds = llm_retry_seconds
        self.approval_expiry_seconds = approval_expiry_seconds
        self.tasks: dict[str, asyncio.Task] = {}
        self.started = False

    # -- lifecycle -------------------------------------------------------------------
    async def start(self) -> None:
        if self.started:
            return
        self.started = True
        c = self.c
        loop = asyncio.get_running_loop()

        if c.llm is not None and getattr(c.llm, "has_credentials", False):
            self.tasks["llm-probe"] = loop.create_task(self._llm_probe(), name="llm-probe")
        elif c.llm is not None:
            log.warning("no LLM configured: running in rule-based mode (LLM unavailable)")

        if c.pipeline is not None:
            await c.pipeline.start()  # subscribes the detector to the collector, starts the ticks

        if is_degraded_docker(c.docker_client):
            log.warning("collector is in degraded mode: Docker unavailable, retrying every %.0fs",
                        self.docker_reconnect_seconds)
            self.tasks["docker-reconnect"] = loop.create_task(self._docker_reconnect(),
                                                              name="docker-reconnect")
        elif c.collector is not None:
            self.tasks["collector"] = loop.create_task(c.collector.run(), name="collector")

        if c.approvals is not None:
            self.tasks["approval-expiry"] = c.approvals.start_expire_loop(self.approval_expiry_seconds)
        await asyncio.sleep(0)

    async def stop(self) -> None:
        if not self.started:
            return
        self.started = False
        c = self.c
        if c.collector is not None:
            try:
                c.collector.stop()
            except Exception:  # noqa: BLE001
                log.exception("collector stop failed")
        tasks, self.tasks = list(self.tasks.values()), {}
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if c.pipeline is not None:
            try:
                await c.pipeline.stop()
            except Exception:  # noqa: BLE001
                log.exception("pipeline stop failed")
        for closer in reversed(list(getattr(c, "closers", []))):
            try:
                result = closer()
                if inspect.isawaitable(result):
                    await result
            except Exception:  # noqa: BLE001
                log.exception("resource cleanup failed")
        c.closers = []  # type: ignore[attr-defined]

    # -- background jobs ---------------------------------------------------------------
    async def _llm_probe(self) -> None:
        llm = self.c.llm
        disabled_by_us = False
        while True:
            try:
                await llm.discover_model()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("LLM model discovery failed")
            if _discovery_ok(llm):
                if disabled_by_us:
                    llm.set_enabled(True)
                log.info("LLM available, model %s", getattr(llm, "model", None))
                return
            if not disabled_by_us:
                log.warning("LLM model discovery failed: switching to rule-based mode, retrying "
                            "every %.0fs", self.llm_retry_seconds)
                llm.set_enabled(False)
                disabled_by_us = True
            await asyncio.sleep(self.llm_retry_seconds)

    async def _docker_reconnect(self) -> None:
        c = self.c
        connector = getattr(c, "docker_connector", connect_docker)
        while True:
            await asyncio.sleep(self.docker_reconnect_seconds)
            try:
                client = await asyncio.to_thread(connector)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("Docker still unavailable: %s", exc)
                continue
            log.info("Docker is reachable again: starting the collector")
            c.docker_client = client
            for comp, attr in ((c.collector, "docker"), (c.executor, "_docker"), (c.faults, "docker")):
                if comp is not None:
                    setattr(comp, attr, client)
            self.tasks["collector"] = asyncio.get_running_loop().create_task(
                c.collector.run(), name="collector")
            return


# ======================================================================= app factories
def create_main_app(container: AppContainer, **runtime_kwargs: Any):
    """``api.create_app`` plus the lifespan that runs the background tasks."""
    app = create_app(container)
    install_sandbox(app, container)  # public /api/sandbox proxy, own CORS and limits
    runtime = Runtime(container, **runtime_kwargs)
    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application):
        async with inner(application):
            await runtime.start()
            try:
                yield
            finally:
                await runtime.stop()

    app.router.lifespan_context = lifespan
    app.state.runtime = runtime
    return app


def create_default_app(env: Optional[Mapping[str, str]] = None):
    """Production factory: settings from ``.env`` and the environment, real Docker and HTTP."""
    env = os.environ if env is None else env
    logging.basicConfig(level=env.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    # httpx logs every request at INFO: the collector scrapes 4 URLs every 5 s.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    settings = load_settings(env.get("SENTINEL_ENV_FILE", ".env"), env=env)
    return create_main_app(build_container(settings, env=env))


def __getattr__(name: str) -> Any:  # ``uvicorn sentinel.main:app``
    if name == "app":
        application = create_default_app()
        globals()["app"] = application
        return application
    raise AttributeError(name)


def main() -> None:
    import uvicorn

    host = os.environ.get("SENTINEL_HOST", DEFAULT_HOST)
    port = int(os.environ.get("SENTINEL_PORT") or os.environ.get("PORT") or DEFAULT_PORT)
    # The WebSocket carries the Clerk token in the query string (`/api/ws?token=...`), so the
    # uvicorn access log is off by default to keep tokens out of the logs.
    access_log = os.environ.get("SENTINEL_ACCESS_LOG", "").strip().lower() in ("1", "true", "yes")
    uvicorn.run(create_default_app(), host=host, port=port, access_log=access_log)


if __name__ == "__main__":
    main()
