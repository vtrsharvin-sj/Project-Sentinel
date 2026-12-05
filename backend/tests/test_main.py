"""Application startup: container wiring, lifespan, graceful degradation and clean shutdown."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from sentinel.config import Settings
from sentinel.main import (
    DockerUnavailable, Runtime, UnavailableDocker, build_container, create_main_app,
    is_degraded_docker, load_resource_limits, REPO_CONFIG_DIR,
)

from .fakes import FakeDockerClient, FakeHttpClient


def _no_docker():
    raise OSError("no docker socket")


def make(tmp_path, *, docker=None, public=True, **kw):
    settings = Settings(public_read_only=public, collect_interval=1)
    kwargs = dict(env={}, db_path=str(tmp_path / "s.db"), config_dir=REPO_CONFIG_DIR,
                  http_client=FakeHttpClient(), **kw)
    if docker is None:
        kwargs["docker_connector"] = _no_docker
    else:
        kwargs["docker_client"] = docker
    return build_container(settings, **kwargs)


class FlakyLLM:
    """LLMClient stand-in with credentials whose model discovery fails until ``works`` is set."""
    has_credentials = True
    model = None

    def __init__(self):
        self.works = False
        self.llm_enabled = True
        self._discovered = []
        self.calls = 0

    @property
    def available(self):
        return self.llm_enabled

    def set_enabled(self, enabled):
        self.llm_enabled = enabled

    def status(self):
        return {"available": self.available, "llm_enabled": self.llm_enabled, "model": self.model,
                "rule_based_mode": False, "last_error": None}

    async def discover_model(self):
        self.calls += 1
        if not self.works:
            raise ConnectionError("nexus unreachable")
        self._discovered = ["chat-model"]
        self.model = "chat-model"
        return self.model


def test_container_builds_without_docker_and_llm(tmp_path):
    c = make(tmp_path)
    try:
        for name in ("graph", "collector", "detector", "predictor", "log_analyzer", "correlator",
                     "investigator", "planner", "safeguards", "executor", "approvals", "verifier",
                     "knowledge", "pipeline", "llm", "notifier", "faults", "autoscaler", "cost",
                     "slo", "value", "postmortem", "copilot"):
            assert getattr(c, name) is not None, name
        assert is_degraded_docker(c.docker_client)
        assert c.llm.available is False and c.llm.has_credentials is False
        from sentinel.demo import DemoRunner
        assert isinstance(c.demo_runner, DemoRunner)
        assert c.demo_runner.faults is c.faults and c.demo_runner.pipeline is c.pipeline
        assert c.demo_runner.approvals is c.approvals and c.demo_runner.llm is c.llm
        # resource limits come from config/services.yaml and feed the Cost_Optimizer
        assert c.cost.resource_limits["orders-api"] == {"cpu_percent": 100.0,
                                                        "memory_bytes": 536870912.0}
        assert c.cost.resource_limits == load_resource_limits(REPO_CONFIG_DIR / "services.yaml")
        assert c.executor._scalable == {"orders-api"}
    finally:
        c.db.close()


def test_db_schema_is_created_when_file_is_missing(tmp_path):
    path = tmp_path / "nested" / "missing.db"
    assert not path.exists()
    c = build_container(Settings(), env={}, db_path=str(path), docker_connector=_no_docker,
                        http_client=FakeHttpClient(), config_dir=REPO_CONFIG_DIR)
    try:
        assert path.exists()
        assert c.db.query("SELECT COUNT(*) AS n FROM incidents")[0]["n"] == 0
    finally:
        c.db.close()


def test_unavailable_docker_raises_on_use():
    d = UnavailableDocker("boom")
    with pytest.raises(DockerUnavailable):
        d.ping()
    with pytest.raises(DockerUnavailable):
        d.containers.list(all=True)


def test_app_starts_degraded_and_health_reports_it(tmp_path):
    c = make(tmp_path)
    app = create_main_app(c)
    with TestClient(app) as client:
        runtime = app.state.runtime
        assert set(runtime.tasks) == {"docker-reconnect", "approval-expiry"}
        assert "collector" not in runtime.tasks
        r = client.get("/api/health")
        assert r.status_code == 200
        body = r.json()
        assert body["status"] == "degraded"
        assert body["docker"]["status"] == "error"
        assert body["database"]["status"] == "ok"
        assert body["llm"] == {"status": "unavailable", "mode": "rule_based",
                               "llm_enabled": True, "model": None}
        assert client.get("/api/services").status_code == 200  # the API keeps serving reads


def test_protected_endpoints_are_401_without_clerk(tmp_path):
    c = make(tmp_path, public=False)
    app = create_main_app(c)
    with TestClient(app) as client:
        assert client.post("/api/faults/reset").status_code == 401
        assert client.put("/api/config/dry-run", json={"enabled": True}).status_code == 401
        assert client.get("/api/incidents").status_code == 401  # reads need auth unless public


def test_public_read_only_serves_gets_but_keeps_mutations_protected(tmp_path):
    c = make(tmp_path, public=True)
    app = create_main_app(c)
    with TestClient(app) as client:
        assert client.get("/api/incidents").status_code == 200
        assert client.post("/api/faults/reset").status_code == 401


def test_background_tasks_run_and_are_cancelled_on_shutdown(tmp_path):
    docker = FakeDockerClient.demo()
    c = make(tmp_path, docker=docker)
    app = create_main_app(c)
    with TestClient(app) as client:
        runtime = app.state.runtime
        assert set(runtime.tasks) == {"collector", "approval-expiry"}
        tasks = list(runtime.tasks.values())
        pipeline_main = c.pipeline._main_task
        assert pipeline_main is not None and not pipeline_main.done()
        assert not any(t.done() for t in tasks)
        assert client.get("/api/health").json()["docker"]["status"] in ("ok", "unknown")
    assert all(t.done() for t in tasks)
    assert all(t.cancelled() for t in tasks)
    assert runtime.tasks == {}
    assert c.pipeline._main_task is None and pipeline_main.done()
    assert c.pipeline._loop_tasks == []


async def test_llm_discovery_failure_means_rule_based_mode_then_recovers(tmp_path, caplog):
    llm = FlakyLLM()
    c = make(tmp_path, docker=FakeDockerClient.demo(), llm=llm)
    rt = Runtime(c, llm_retry_seconds=0.02)
    caplog.set_level("WARNING", logger="sentinel.main")
    await rt.start()
    try:
        for _ in range(200):
            if llm.calls >= 2:
                break
            await asyncio.sleep(0.01)
        assert llm.available is False
        assert any("rule-based" in r.getMessage() for r in caplog.records)
        llm.works = True
        await asyncio.wait_for(rt.tasks["llm-probe"], 2)
        assert llm.available is True and llm.model == "chat-model"
    finally:
        await rt.stop()


async def test_collector_starts_once_docker_becomes_reachable(tmp_path):
    state = {"up": False}
    docker = FakeDockerClient.demo()

    def connector():
        if not state["up"]:
            raise OSError("down")
        return docker

    c = make(tmp_path)
    c.docker_connector = connector
    rt = Runtime(c, docker_reconnect_seconds=0.02)
    await rt.start()
    try:
        assert "collector" not in rt.tasks
        state["up"] = True
        for _ in range(200):
            if "collector" in rt.tasks:
                break
            await asyncio.sleep(0.01)
        assert "collector" in rt.tasks
        assert c.collector.docker is docker and c.executor._docker is docker
        assert c.docker_client is docker and not is_degraded_docker(c.docker_client)
    finally:
        await rt.stop()
