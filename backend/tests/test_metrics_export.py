"""Tests for the Prometheus export."""
from prometheus_client.parser import text_string_to_metric_families

from sentinel.db import Database
from sentinel.metrics_export import record_llm_latency, render_metrics


def parse(data: bytes):
    out = {}
    for fam in text_string_to_metric_families(data.decode()):
        for s in fam.samples:
            out[(s.name, tuple(sorted(s.labels.items())))] = s.value
    return out


def seeded():
    db = Database(":memory:")
    db.insert_metric_sample(1, "orders-api", "up", 0)
    db.insert_metric_sample(2, "orders-api", "up", 1)
    db.insert_metric_sample(2, "postgres", "up", 0)
    db.insert("incidents", {"state": "detected", "severity": 1, "created_ts": 1})
    db.insert("incidents", {"state": "detected", "severity": 1, "created_ts": 1})
    db.insert("incidents", {"state": "resolved", "severity": 1, "created_ts": 1, "ttr_seconds": 10})
    db.insert("incidents", {"state": "resolved", "severity": 1, "created_ts": 1, "ttr_seconds": 30})
    db.insert("actions", {"type": "restart", "target": "x", "status": "succeeded", "created_ts": 1})
    db.insert("actions", {"type": "restart", "target": "x", "status": "succeeded", "created_ts": 2})
    return db


def test_render_values():
    m = parse(render_metrics(seeded(), {"available": True}))
    assert m[("sentinel_service_up", (("service", "orders-api"),))] == 1
    assert m[("sentinel_service_up", (("service", "postgres"),))] == 0
    assert m[("sentinel_open_incidents", (("state", "detected"),))] == 2
    assert m[("sentinel_actions_total", (("status", "succeeded"), ("type", "restart")))] == 2
    assert m[("sentinel_mttr_seconds", ())] == 20
    assert m[("sentinel_llm_available", ())] == 1


def test_empty_db_and_no_llm():
    m = parse(render_metrics(Database(":memory:")))
    assert m[("sentinel_mttr_seconds", ())] == 0
    assert m[("sentinel_llm_available", ())] == 0


def test_llm_latency_histogram():
    before = parse(render_metrics(Database(":memory:"))).get(("sentinel_llm_call_latency_seconds_count", ()), 0)
    record_llm_latency(0.3)
    record_llm_latency(-1)
    m = parse(render_metrics(Database(":memory:")))
    assert m[("sentinel_llm_call_latency_seconds_count", ())] == before + 1
