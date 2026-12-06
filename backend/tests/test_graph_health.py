"""Dependency_Graph health is kept current from collector samples (Requirement 3.8).

Found during the live deployment: nothing called ``graph.set_health``, so /api/services
reported every service as ``unknown`` and the dashboard map stayed gray.
"""
from pathlib import Path

from sentinel.db import Database
from sentinel.graph import DependencyGraph
from sentinel.models import MetricSample
from sentinel.pipeline import IncidentPipeline

SERVICES_YAML = Path(__file__).resolve().parents[2] / "config" / "services.yaml"


def _pipeline(tmp_path):
    db = Database(str(tmp_path / "t.db"))
    graph = DependencyGraph.from_yaml(SERVICES_YAML)
    pipe = IncidentPipeline.__new__(IncidentPipeline)
    pipe.db, pipe.graph = db, graph
    return pipe, db, graph


def _s(service, metric, value, ts=1.0):
    return MetricSample(ts=ts, service=service, metric=metric, value=value)


def test_health_follows_samples(tmp_path):
    pipe, db, graph = _pipeline(tmp_path)
    assert graph.health("redis") == "unknown"
    pipe.update_graph_health([_s("redis", "container_up", 1.0), _s("redis", "health_ok", 1.0),
                              _s("postgres", "container_up", 1.0), _s("postgres", "health_ok", 0.0)])
    assert graph.health("redis") == "healthy"
    assert graph.health("postgres") == "down"
    db.execute("INSERT INTO alerts(service, metric, state, first_ts, last_ts) VALUES('redis','cpu_percent','active',1,1)")
    pipe.update_graph_health([_s("redis", "container_up", 1.0), _s("redis", "health_ok", 1.0)])
    assert graph.health("redis") == "degraded"


def test_samples_without_health_metrics_and_unknown_services_are_ignored(tmp_path):
    pipe, _, graph = _pipeline(tmp_path)
    pipe.update_graph_health([_s("redis", "cpu_percent", 5.0), _s("not-a-service", "container_up", 0.0)])
    assert graph.health("redis") == "unknown"


def test_burn_rate_alert_does_not_degrade_a_healthy_service(tmp_path):
    # Live-server regression: gateway and orders-api showed `degraded` for over an hour although
    # containers, health checks and live metrics were fine, only an SLO burn-rate alert (no
    # incident, computed over the last hour) was active.
    pipe, db, graph = _pipeline(tmp_path)
    db.execute("INSERT INTO alerts(service, metric, method, state, first_ts, last_ts) "
               "VALUES('redis','slo_latency','burn_rate','active',1,1)")
    up = [_s("redis", "container_up", 1.0), _s("redis", "health_ok", 1.0)]
    pipe.update_graph_health(up)
    assert graph.health("redis") == "healthy"
    # a real detector alert on the same service still degrades it
    db.execute("INSERT INTO alerts(service, metric, method, state, first_ts, last_ts) "
               "VALUES('redis','cpu_percent','zscore','active',1,1)")
    pipe.update_graph_health(up)
    assert graph.health("redis") == "degraded"
    # and a failing health check is `down` whatever the alerts say
    pipe.update_graph_health([_s("redis", "container_up", 1.0), _s("redis", "health_ok", 0.0)])
    assert graph.health("redis") == "down"
