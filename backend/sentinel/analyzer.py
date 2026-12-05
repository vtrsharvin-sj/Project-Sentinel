"""Rule_Based_Analyzer: deterministic fallback for investigation and planning.

Self-contained: it defines its own light input structures so it does not depend
on other sentinel modules.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional, Sequence

CPU_THRESHOLD = 90.0
MEMORY_THRESHOLD = 90.0
DEPLOY_WINDOW_SECONDS = 300.0
DEPENDENCY_SERVICES = ("postgres", "redis")
APP_SERVICE = "orders-api"

# Metric names understood by the analyzer.
CPU_METRICS = {"cpu", "cpu_percent"}
MEMORY_METRICS = {"memory", "memory_percent", "memory_usage_percent"}
LATENCY_METRICS = {"latency_p95", "p95_latency", "p95_latency_ms", "latency_p95_ms"}
RUNNING_METRICS = {"running", "container_running", "container_up", "up"}
ERROR_METRICS = {"error_rate", "errors", "error_count", "http_errors"}
HEALTH_METRICS = {"health", "healthy", "health_ok", "health_check", "dependency_health"}

ESCALATION_ORDER: dict[str, list[str]] = {
    "cpu_saturation": ["restart", "scale"],
    "memory_exhaustion": ["restart", "scale"],
    "latency": ["restart", "scale"],
    "crash": ["restart", "rollback"],
    "dependency_failure": ["restart", "isolate"],
    "bad_deployment": ["rollback", "restart"],
}


@dataclass
class AlertInput:
    service: str
    metric: str
    observed: float
    baseline: Optional[float] = None
    method: str = "threshold"
    timestamp: Optional[float] = None
    id: Optional[int] = None  # metric sample id -> evidence "m:<id>"
    log_ids: Sequence[int] = field(default_factory=tuple)  # -> "l:<id>"


@dataclass
class EventInput:
    type: str  # e.g. "deployment"
    service: Optional[str] = None
    timestamp: Optional[float] = None
    id: Optional[int] = None  # -> evidence "e:<id>"


@dataclass
class IncidentContext:
    alerts: Sequence[AlertInput] = field(default_factory=tuple)
    events: Sequence[EventInput] = field(default_factory=tuple)
    # Returns the dependency depth of a service (larger = deeper).
    dependency_depth: Optional[Callable[[str], int]] = None


@dataclass
class RootCauseResult:
    category: str
    affected_service: str
    root_cause: str
    confidence: float
    evidence: list[str]
    recommended_action_type: str
    source: str = "rule_based"


def escalation_order(category: str) -> list[str]:
    """Ordered list of actions to try for a category."""
    return list(ESCALATION_ORDER.get(category, ["restart"]))


def next_untried_action(category: str, attempted: Iterable[str]) -> Optional[str]:
    """First action in the escalation order not yet attempted, or None."""
    done = set(attempted)
    for action in escalation_order(category):
        if action not in done:
            return action
    return None


def _evidence(alerts: Iterable[AlertInput], events: Iterable[EventInput] = ()) -> list[str]:
    out: list[str] = []

    def add(item: str) -> None:
        if item not in out:
            out.append(item)

    for a in alerts:
        if a.id is not None:
            add(f"m:{a.id}")
        for lid in a.log_ids:
            add(f"l:{lid}")
    for e in events:
        if e.id is not None:
            add(f"e:{e.id}")
    return out


def _result(category, service, text, confidence, alerts, events=()) -> RootCauseResult:
    return RootCauseResult(
        category=category,
        affected_service=service,
        root_cause=text,
        confidence=confidence,
        evidence=_evidence(alerts, events),
        recommended_action_type=escalation_order(category)[0],
    )


def _is_failing_dependency_alert(a: AlertInput) -> bool:
    m = a.metric
    if m in RUNNING_METRICS or m in HEALTH_METRICS:
        return a.observed == 0
    return False


def analyze(ctx: IncidentContext) -> RootCauseResult:
    alerts = list(ctx.alerts)
    events = list(ctx.events)
    if not alerts:
        return RootCauseResult("unknown", "unknown", "No alerts to analyze", 0.1, [], "restart")

    def of(metrics):
        return [a for a in alerts if a.metric in metrics]

    errors = of(ERROR_METRICS)

    # 1. Bad deployment: errors right after a deployment event.
    deploys = [e for e in events if e.type == "deployment"]
    for dep in deploys:
        for err in errors:
            if dep.service and err.service != dep.service:
                continue
            if dep.timestamp is None or err.timestamp is None:
                continue
            delta = err.timestamp - dep.timestamp
            if 0 <= delta <= DEPLOY_WINDOW_SECONDS:
                return _result(
                    "bad_deployment", err.service,
                    f"Errors on {err.service} began {delta:.0f}s after a deployment",
                    0.85, [err], [dep],
                )

    # 2. Dependency failure: postgres/redis failing together with orders-api errors.
    failing_deps = [
        a for a in alerts
        if a.service in DEPENDENCY_SERVICES and _is_failing_dependency_alert(a)
    ]
    app_errors = [a for a in errors if a.service == APP_SERVICE]
    if failing_deps and app_errors:
        depth = ctx.dependency_depth or (lambda s: 1 if s in DEPENDENCY_SERVICES else 0)
        target = max(failing_deps, key=lambda a: (depth(a.service), a.service))
        used = [a for a in failing_deps if a.service == target.service] + app_errors
        return _result(
            "dependency_failure", target.service,
            f"{target.service} is failing and {APP_SERVICE} is reporting errors as a result",
            0.85, used,
        )

    # 3. Crash: container not running.
    crashed = [a for a in of(RUNNING_METRICS) if a.observed == 0]
    if crashed:
        a = crashed[0]
        return _result("crash", a.service, f"Container {a.service} is not running", 0.9, [a])

    # 4. CPU saturation.
    cpu = [a for a in of(CPU_METRICS) if a.observed > CPU_THRESHOLD]
    if cpu:
        a = max(cpu, key=lambda x: x.observed)
        return _result(
            "cpu_saturation", a.service,
            f"CPU on {a.service} is at {a.observed:.0f}%, above {CPU_THRESHOLD:.0f}%", 0.85, [a],
        )

    # 5. Memory exhaustion.
    mem = [a for a in of(MEMORY_METRICS) if a.observed > MEMORY_THRESHOLD]
    if mem:
        a = max(mem, key=lambda x: x.observed)
        return _result(
            "memory_exhaustion", a.service,
            f"Memory on {a.service} is at {a.observed:.0f}% of its limit", 0.85, [a],
        )

    # 6. Latency with normal CPU and memory.
    lat = of(LATENCY_METRICS)
    if lat:
        a = lat[0]
        return _result(
            "latency", a.service,
            f"p95 latency on {a.service} rose to {a.observed:g} with CPU and memory normal",
            0.7, [a],
        )

    a = alerts[0]
    return RootCauseResult(
        "unknown", a.service, f"Unrecognized alert signature on {a.service}", 0.2,
        _evidence(alerts, events), "restart",
    )
