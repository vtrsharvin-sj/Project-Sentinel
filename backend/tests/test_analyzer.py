from sentinel.analyzer import (
    AlertInput, EventInput, IncidentContext, analyze, escalation_order, next_untried_action,
)


def A(service, metric, observed, **kw):
    return AlertInput(service=service, metric=metric, observed=observed, baseline=1, **kw)


def test_cpu():
    r = analyze(IncidentContext(alerts=[A("orders-api", "cpu_percent", 97, id=1)]))
    assert (r.category, r.affected_service, r.recommended_action_type) == ("cpu_saturation", "orders-api", "restart")
    assert r.evidence == ["m:1"]


def test_cpu_not_above_threshold_is_unknown():
    assert analyze(IncidentContext(alerts=[A("orders-api", "cpu_percent", 90)])).category == "unknown"


def test_memory():
    r = analyze(IncidentContext(alerts=[A("orders-api", "memory_percent", 95, id=2)]))
    assert (r.category, r.recommended_action_type) == ("memory_exhaustion", "restart")


def test_latency():
    r = analyze(IncidentContext(alerts=[A("gateway", "p95_latency_ms", 900, id=3)]))
    assert (r.category, r.recommended_action_type) == ("latency", "restart")


def test_crash():
    r = analyze(IncidentContext(alerts=[A("redis", "container_running", 0, id=4)]))
    assert (r.category, r.affected_service, r.recommended_action_type) == ("crash", "redis", "restart")


def test_dependency_failure_targets_deepest():
    depth = {"postgres": 2, "redis": 1}.get
    ctx = IncidentContext(
        alerts=[
            A("orders-api", "error_rate", 0.5, id=10),
            A("redis", "health", 0, id=11),
            A("postgres", "health", 0, id=12),
        ],
        dependency_depth=lambda s: depth(s, 0),
    )
    r = analyze(ctx)
    assert (r.category, r.affected_service, r.recommended_action_type) == ("dependency_failure", "postgres", "restart")
    assert set(r.evidence) == {"m:10", "m:12"}


def test_bad_deployment():
    ctx = IncidentContext(
        alerts=[A("orders-api", "error_rate", 0.4, id=5, timestamp=1060.0)],
        events=[EventInput(type="deployment", service="orders-api", timestamp=1000.0, id=7)],
    )
    r = analyze(ctx)
    assert (r.category, r.recommended_action_type) == ("bad_deployment", "rollback")
    assert r.evidence == ["m:5", "e:7"]


def test_errors_long_after_deployment_not_bad_deployment():
    ctx = IncidentContext(
        alerts=[A("orders-api", "error_rate", 0.4, timestamp=5000.0)],
        events=[EventInput(type="deployment", service="orders-api", timestamp=1000.0)],
    )
    assert analyze(ctx).category != "bad_deployment"


def test_no_alerts_unknown():
    assert analyze(IncidentContext()).category == "unknown"


def test_escalation_orders():
    assert escalation_order("cpu_saturation") == ["restart", "scale"]
    assert escalation_order("crash") == ["restart", "rollback"]
    assert escalation_order("dependency_failure") == ["restart", "isolate"]
    assert escalation_order("bad_deployment") == ["rollback", "restart"]


def test_next_untried_action():
    assert next_untried_action("bad_deployment", []) == "rollback"
    assert next_untried_action("bad_deployment", ["rollback"]) == "restart"
    assert next_untried_action("bad_deployment", ["rollback", "restart"]) is None
