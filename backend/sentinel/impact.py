"""Impact simulator (Requirement 24.1).

``impact_preview(action_type, target, graph)`` lists exactly the services that
transitively depend on the target, the expected disruption for the action, a
criticality-weighted blast radius score (0..100) and approval-card text. The
result is a plain JSON-serializable dict, stored with the Approval_Request.
"""
from __future__ import annotations

from typing import Any

from .graph import DependencyGraph

# action -> (min_seconds, max_seconds) of dependent interruption; None = no interruption
DISRUPTION_SECONDS: dict[str, tuple[float, float] | None] = {
    "restart": (5.0, 15.0),
    "scale": None,
    "rollback": (10.0, 30.0),
}
ISOLATE = "isolate"


def _disruption(action_type: str, target: str, has_dependents: bool) -> dict[str, Any]:
    if action_type == ISOLATE:
        return {"kind": "until_reconnected", "min_seconds": None, "max_seconds": None,
                "description": f"Dependents lose {target} until it is reconnected."}
    window = DISRUPTION_SECONDS.get(action_type)
    if window is None:
        return {"kind": "none", "min_seconds": 0.0, "max_seconds": 0.0,
                "description": "No disruption expected."}
    lo, hi = window
    return {"kind": "interruption", "min_seconds": lo, "max_seconds": hi,
            "description": (f"{action_type.capitalize()} interrupts {target} for an estimated "
                            f"{lo:g}-{hi:g} s." if has_dependents else
                            f"{action_type.capitalize()} interrupts {target} for an estimated "
                            f"{lo:g}-{hi:g} s; no other service depends on it.")}


def blast_radius_score(action_type: str, target: str, graph: DependencyGraph) -> float:
    """Criticality-weighted share of the other services affected, 0..100.

    Actions that do not disrupt dependents (scale) score 0.
    """
    deps = graph.dependents(target)
    if not deps or (action_type != ISOLATE and DISRUPTION_SECONDS.get(action_type) is None):
        return 0.0
    crit = lambda s: max(0.0, float(graph.node(s).criticality))  # noqa: E731
    total = sum(crit(s) for s in graph.nodes if s != target)
    if total <= 0:
        return 0.0
    return max(0.0, min(100.0, 100.0 * sum(crit(s) for s in deps) / total))


def impact_preview(action_type: str, target: str, graph: DependencyGraph) -> dict[str, Any]:
    """Raises KeyError if ``target`` is not in the graph."""
    graph.node(target)  # validates
    dependents = sorted(graph.dependents(target))
    disruption = _disruption(action_type, target, bool(dependents))
    score = round(blast_radius_score(action_type, target, graph), 2)
    deps = [{"service": s, "criticality": graph.node(s).criticality} for s in dependents]

    if dependents:
        affected = f"Affects {len(dependents)} dependent service(s): {', '.join(dependents)}."
    else:
        affected = "No other service depends on it."
    text = (f"{action_type} {target}: {disruption['description']} {affected} "
            f"Blast radius {score:g}/100.")
    return {
        "action_type": action_type,
        "target": target,
        "dependents": dependents,
        "dependent_details": deps,
        "disruption": disruption,
        "blast_radius": score,
        "text": text,
    }
