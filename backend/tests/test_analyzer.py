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


def _dep(kind, tag="faulty", prev="latest", **kw):
    return EventInput(type="deployment", service="orders-api", timestamp=1000.0, id=7,
                      detail={"image_tag": tag, "previous_tag": prev, "kind": kind}, **kw)


def _errs():
    return [A("orders-api", "error_rate", 0.4, id=5, timestamp=1060.0)]


def test_error_alert_after_deploy_kind_is_bad_deployment():
    r = analyze(IncidentContext(alerts=_errs(), events=[_dep("deploy")]))
    assert (r.category, r.recommended_action_type) == ("bad_deployment", "rollback")


def test_error_alert_after_restore_or_rollback_is_not_bad_deployment():
    for kind, tag, prev in (("restore", "latest", "faulty"), ("rollback", "latest", "faulty")):
        r = analyze(IncidentContext(alerts=_errs(), events=[_dep(kind, tag, prev)]))
        assert r.category != "bad_deployment", kind


def test_deploy_superseded_by_a_later_restore_is_not_a_signal():
    # live incident #47: deploy at 1000, reset restore at 1170, transient errors at 1260
    restore = EventInput(type="deployment", service="orders-api", timestamp=1170.0, id=8,
                         detail={"image_tag": "latest", "previous_tag": "faulty", "kind": "restore"})
    errs = [A("orders-api", "error_rate", 0.4, id=5, timestamp=1260.0)]
    assert analyze(IncidentContext(alerts=errs, events=[_dep("deploy"), restore])).category != "bad_deployment"
    # a new deploy after the restore is live again
    redeploy = EventInput(type="deployment", service="orders-api", timestamp=1200.0, id=9,
                          detail={"image_tag": "faulty", "previous_tag": "latest", "kind": "deploy"})
    r = analyze(IncidentContext(alerts=errs, events=[_dep("deploy"), restore, redeploy]))
    assert r.category == "bad_deployment" and r.evidence[-1] == "e:9"


def test_deploy_without_tag_change_is_not_a_signal():
    r = analyze(IncidentContext(alerts=_errs(), events=[_dep("deploy", "latest", "latest")]))
    assert r.category != "bad_deployment"


def test_errors_on_dependent_after_dependency_deploy_blame_the_deployed_service():
    deps = {"gateway": {"orders-api", "postgres"}}
    ctx = IncidentContext(alerts=[A("gateway", "error_rate", 0.8, id=9, timestamp=1060.0)],
                          events=[_dep("deploy")], dependencies_of=lambda s: deps.get(s, set()))
    r = analyze(ctx)
    assert (r.category, r.affected_service, r.recommended_action_type) == ("bad_deployment", "orders-api", "rollback")
    # without the dependency graph an unrelated service's errors are not blamed on the deploy
    assert analyze(IncidentContext(alerts=ctx.alerts, events=ctx.events)).category != "bad_deployment"


def test_errors_stamped_during_the_rollout_still_count():
    # live incident #45: gateway error alert stamped 1.1 s before the deploy event
    deps = {"gateway": {"orders-api"}}
    ctx = IncidentContext(alerts=[A("gateway", "error_rate", 0.8, id=9, timestamp=998.9)],
                          events=[_dep("deploy")], dependencies_of=lambda s: deps.get(s, set()))
    assert analyze(ctx).category == "bad_deployment"
    early = IncidentContext(alerts=[A("gateway", "error_rate", 0.8, timestamp=900.0)],
                            events=[_dep("deploy")], dependencies_of=lambda s: deps.get(s, set()))
    assert analyze(early).category != "bad_deployment"


def test_unknown_cites_only_its_alerts():
    r = analyze(IncidentContext(alerts=[A("gateway", "error_rate", 0.8, id=9)],
                                events=[EventInput(type="container_discovered", service="redis", id=i) for i in (1, 2, 3)]))
    assert r.category == "unknown" and r.evidence == ["m:9"]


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
