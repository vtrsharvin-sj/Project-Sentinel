"""Unit tests for the Collector using the in-memory fakes."""
from __future__ import annotations

import asyncio
import json

import pytest

from sentinel.collector import Collector, cpu_percent, parse_severity
from sentinel.config import Settings
from sentinel.db import Database
from tests.fakes import FakeDockerClient, FakeHttpClient, make_stats

NOW = 1_700_000_000.0


def _setup(interval: int = 5):
    docker = FakeDockerClient.demo()
    http = FakeHttpClient()
    for svc in ("gateway", "orders-api"):
        http.get_responses[f"http://{svc}:8000/health"] = (200, {"status": "ok"})
        http.get_responses[f"http://{svc}:8000/metrics"] = (200, {
            "request_count": 100, "error_count": 10, "request_rate": 12.5, "p95_latency_ms": 80.0})
    db = Database(":memory:")
    clock = {"t": NOW}
    col = Collector(docker, http, db, Settings(collect_interval=interval), clock=lambda: clock["t"])
    return docker, http, db, col, clock


def _latest(samples, service, metric):
    vals = [s.value for s in samples if s.service == service and s.metric == metric]
    return vals[-1] if vals else None


def test_cpu_percent_from_deltas():
    assert cpu_percent(make_stats()) == pytest.approx(20.0)
    assert cpu_percent({}) == 0.0


@pytest.mark.parametrize("msg,sev", [
    ("2024 ERROR boom", "error"), ("WARNING slow", "warn"), ("warn: x", "warn"),
    ("INFO ok", "info"), ("plain line", "info"), ("FATAL crash", "error"),
])
def test_parse_severity(msg, sev):
    assert parse_severity(msg) == sev


async def test_collect_once_stores_all_metrics():
    docker, http, db, col, _ = _setup()
    samples = await col.collect_once()
    for svc in ("gateway", "orders-api", "postgres", "redis"):
        for m in ("cpu_percent", "memory_bytes", "memory_percent", "net_rx_bytes", "net_tx_bytes",
                  "container_up", "restart_count", "health_ok"):
            assert _latest(samples, svc, m) is not None, (svc, m)
    assert _latest(samples, "gateway", "cpu_percent") == pytest.approx(20.0)
    assert _latest(samples, "gateway", "memory_bytes") == 100 * 2**20
    assert _latest(samples, "gateway", "memory_percent") == pytest.approx(100 / 512 * 100)
    assert _latest(samples, "gateway", "request_rate") == 12.5
    assert _latest(samples, "gateway", "error_rate") == pytest.approx(0.1)
    assert _latest(samples, "gateway", "p95_latency_ms") == 80.0
    assert _latest(samples, "gateway", "request_count") == 100
    assert _latest(samples, "postgres", "request_rate") is None
    assert _latest(samples, "gateway", "health_ok") == 1.0
    assert _latest(samples, "gateway", "collection_failure") is None
    stored = db.query_metric_samples(service="gateway", metric="cpu_percent")
    assert len(stored) == 1 and stored[0]["ts"] == NOW


async def test_error_rate_uses_interval_delta_and_handles_reset():
    _, http, _, col, _ = _setup()
    await col.collect_once()
    http.get_responses["http://gateway:8000/metrics"] = (200, {
        "request_count": 200, "error_count": 60, "request_rate": 1, "p95_latency_ms": 1})
    s = await col.collect_once()
    assert _latest(s, "gateway", "error_rate") == pytest.approx(0.5)
    http.get_responses["http://gateway:8000/metrics"] = (200, {
        "request_count": 10, "error_count": 0, "request_rate": 1, "p95_latency_ms": 1})
    s = await col.collect_once()
    assert _latest(s, "gateway", "error_rate") == 0.0


async def test_health_failures():
    docker, http, _, col, _ = _setup()
    http.get_responses["http://orders-api:8000/health"] = (503, None)
    docker.containers.get("postgres").health_status = "unhealthy"
    s = await col.collect_once()
    assert _latest(s, "orders-api", "health_ok") == 0.0
    assert _latest(s, "postgres", "health_ok") == 0.0
    assert _latest(s, "redis", "health_ok") == 1.0
    http.raise_urls.add("http://gateway:8000/health")
    s = await col.collect_once()
    assert _latest(s, "gateway", "health_ok") == 0.0


async def test_failure_sample_and_other_services_continue():
    docker, http, db, col, _ = _setup()
    docker.containers.get("redis").stats_error = RuntimeError("docker api error")
    s = await col.collect_once()
    assert _latest(s, "redis", "collection_failure") == 1.0
    assert _latest(s, "redis", "cpu_percent") is None
    assert _latest(s, "postgres", "cpu_percent") is not None
    assert _latest(s, "gateway", "cpu_percent") is not None
    assert db.query_metric_samples(service="redis", metric="collection_failure")


async def test_metrics_endpoint_failure_is_collection_failure():
    _, http, _, col, _ = _setup()
    http.get_responses["http://orders-api:8000/metrics"] = (500, None)
    s = await col.collect_once()
    assert _latest(s, "orders-api", "collection_failure") == 1.0
    assert _latest(s, "orders-api", "cpu_percent") is not None
    assert _latest(s, "gateway", "request_rate") is not None


async def test_discovery_failure_records_failure_for_known_services():
    docker, _, _, col, _ = _setup()
    await col.collect_once()

    def boom(**_):
        raise RuntimeError("socket gone")
    docker.containers.list = boom
    s = await col.collect_once()
    assert {x.service for x in s if x.metric == "collection_failure"} == {
        "gateway", "orders-api", "postgres", "redis"}


async def test_unmanaged_containers_ignored_and_new_ones_discovered():
    docker, _, _, col, _ = _setup()
    docker.add("other", labels={})
    s = await col.collect_once()
    assert not any(x.service == "other" for x in s)
    docker.add("extra", labels={"sentinel.managed": "true"})
    s = await col.collect_once()
    assert any(x.service == "extra" for x in s)


async def test_state_change_events_and_stopped_container():
    docker, _, db, col, clock = _setup()
    await col.collect_once()
    events = db.query("SELECT * FROM events WHERE type='container_discovered'")
    assert len(events) == 4

    docker.containers.get("redis").stop()
    clock["t"] += 5
    s = await col.collect_once()
    assert _latest(s, "redis", "container_up") == 0.0
    assert _latest(s, "redis", "health_ok") == 0.0
    assert _latest(s, "redis", "cpu_percent") is None
    ev = db.query("SELECT * FROM events WHERE service='redis' AND type='container_state_change'")
    assert len(ev) == 1 and json.loads(ev[0]["detail"]) == {"from": "running", "to": "exited"}

    docker.containers.get("redis").restart()
    clock["t"] += 5
    s = await col.collect_once()
    assert _latest(s, "redis", "container_up") == 1.0
    assert _latest(s, "redis", "restart_count") == 1.0
    assert db.query("SELECT * FROM events WHERE service='redis' AND type='container_restart'")
    assert len(db.query("SELECT * FROM events WHERE service='redis' AND type='container_state_change'")) == 2


async def test_removed_container_marked_missing_once():
    docker, _, db, col, _ = _setup()
    await col.collect_once()
    docker.containers.get("redis").remove()
    s = await col.collect_once()
    assert _latest(s, "redis", "container_up") == 0.0
    await col.collect_once()
    ev = db.query("SELECT * FROM events WHERE service='redis' AND type='container_state_change'")
    assert len(ev) == 1


async def test_logs_collected_since_last_cycle_without_duplicates():
    docker, _, db, col, clock = _setup()
    gw = docker.containers.get("gateway")
    gw.log_data = [(NOW - 2, "INFO started"), (NOW - 1, "ERROR db down"), (NOW - 0.5, "WARN slow")]
    await col.collect_once()
    rows = db.query("SELECT * FROM log_lines WHERE service='gateway' ORDER BY ts")
    assert [r["severity"] for r in rows] == ["info", "error", "warn"]
    assert rows[1]["message"] == "ERROR db down"
    assert rows[1]["ts"] == pytest.approx(NOW - 1, abs=1e-3)

    clock["t"] += 5
    gw.log_data.append((NOW + 2, "ERROR again"))
    await col.collect_once()
    rows = db.query("SELECT * FROM log_lines WHERE service='gateway'")
    assert len(rows) == 4


async def test_log_failure_records_collection_failure():
    docker, _, _, col, _ = _setup()
    docker.containers.get("gateway").logs_error = RuntimeError("no logs")
    s = await col.collect_once()
    assert _latest(s, "gateway", "collection_failure") == 1.0
    assert _latest(s, "gateway", "cpu_percent") is not None


async def test_subscribers_receive_samples_sync_and_async():
    _, _, _, col, _ = _setup()
    got_sync, got_async = [], []

    async def acb(samples):
        got_async.append(samples)

    col.subscribe(lambda samples: got_sync.append(samples))
    col.subscribe(acb)
    col.subscribe(lambda samples: 1 / 0)  # failing subscriber must not break the cycle
    s = await col.collect_once()
    assert got_sync == [s] and got_async == [s]


async def test_run_loop_collects_repeatedly_and_stops():
    _, _, db, col, _ = _setup(interval=1)
    task = asyncio.create_task(col.run())
    await asyncio.sleep(1.5)
    col.stop()
    await asyncio.wait_for(task, timeout=3)
    n = len(db.query_metric_samples(service="gateway", metric="container_up"))
    assert n >= 2


async def test_replica_does_not_shadow_primary_container():
    # Live-server regression: scale-out replicas copy sentinel.service=orders-api; the collector
    # kept whichever container Docker listed last, so a stopped replica read as orders-api down.
    docker, _, _, col, _ = _setup()
    primary = docker.containers.get("orders-api")
    docker.containers._items.pop("orders-api")
    docker.add("orders-api-2", "orders-api:latest", status="exited",
               labels={**primary.labels, "sentinel.replica_of": "orders-api"},
               networks=["sentinel-app"])
    docker.containers._items["orders-api"] = primary  # primary listed after the replica
    docker.add("orders-api-3", "orders-api:latest", status="exited",
               labels={**primary.labels, "sentinel.replica_of": "orders-api"},
               networks=["sentinel-app"])
    s = await col.collect_once()
    assert _latest(s, "orders-api", "container_up") == 1.0
    assert {x.service for x in s} == {"gateway", "orders-api", "postgres", "redis"}


def _deploy_events(db):
    return [json.loads(e["detail"]) for e in db.query("SELECT * FROM events WHERE type='deployment' ORDER BY id")]


async def test_out_of_band_image_change_records_one_deploy_event():
    docker, _, db, col, clock = _setup()
    await col.collect_once()
    docker.containers.get("orders-api").image_ref = "orders-api:v2"
    for _ in range(4):
        clock["t"] += 5
        await col.collect_once()
    evs = _deploy_events(db)
    assert len(evs) == 1
    assert (evs[0]["kind"], evs[0]["image_tag"], evs[0]["previous_tag"]) == ("deploy", "v2", "latest")


async def test_image_change_already_recorded_by_sentinel_is_not_duplicated():
    docker, _, db, col, clock = _setup()
    await col.collect_once()
    docker.containers.get("orders-api").image_ref = "orders-api:faulty"
    db.insert("deployments", {"service": "orders-api", "image_tag": "faulty", "previous_tag": "latest",
                              "ts": clock["t"], "kind": "deploy"})
    for _ in range(3):
        clock["t"] += 5
        await col.collect_once()
    assert len(_deploy_events(db)) == 1
