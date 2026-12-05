import json

import pytest
from hypothesis import given, strategies as st

from sentinel.graph import DependencyGraph, Node
from sentinel.impact import impact_preview


def _chain():
    # gateway -> orders -> db ; gateway -> cache
    return DependencyGraph(
        [Node("gateway", 1.0), Node("orders", 0.8), Node("db", 0.5), Node("cache", 0.2)],
        [("gateway", "orders"), ("orders", "db"), ("gateway", "cache")])


@st.composite
def graph_and_target(draw):
    n = draw(st.integers(1, 8))
    names = [f"s{i}" for i in range(n)]
    crits = draw(st.lists(st.floats(0, 1), min_size=n, max_size=n))
    edges = [(names[i], names[j]) for i in range(n) for j in range(i + 1, n)
             if draw(st.booleans())]
    g = DependencyGraph([Node(a, c) for a, c in zip(names, crits)], edges)
    return g, draw(st.sampled_from(names))


# Feature: project-sentinel, Property 40: Impact preview covers dependents
# **Validates: Requirements 24.1**
@given(graph_and_target(), st.sampled_from(["restart", "scale", "rollback", "isolate"]))
def test_property_40_preview_lists_exactly_transitive_dependents(gt, action):
    g, target = gt
    p = impact_preview(action, target, g)
    assert set(p["dependents"]) == g.dependents(target)
    assert len(p["dependents"]) == len(set(p["dependents"]))
    assert 0 <= p["blast_radius"] <= 100
    json.dumps(p)


def test_dependents_are_transitive():
    p = impact_preview("restart", "db", _chain())
    assert p["dependents"] == ["gateway", "orders"]


def test_disruption_per_action():
    g = _chain()
    r = impact_preview("restart", "db", g)["disruption"]
    assert (r["min_seconds"], r["max_seconds"]) == (5.0, 15.0)
    b = impact_preview("rollback", "db", g)["disruption"]
    assert (b["min_seconds"], b["max_seconds"]) == (10.0, 30.0)
    assert impact_preview("scale", "db", g)["disruption"]["kind"] == "none"
    assert impact_preview("isolate", "db", g)["disruption"]["kind"] == "until_reconnected"


def test_blast_radius_weighted_and_text():
    g = _chain()
    p = impact_preview("restart", "db", g)
    assert p["blast_radius"] == pytest.approx(100 * 1.8 / 2.0)
    assert "gateway" in p["text"] and "orders" in p["text"] and "5-15 s" in p["text"]
    assert impact_preview("scale", "db", g)["blast_radius"] == 0
    leaf = impact_preview("restart", "gateway", g)
    assert leaf["dependents"] == [] and leaf["blast_radius"] == 0
    assert "No other service" in leaf["text"]


def test_unknown_target_raises():
    with pytest.raises(KeyError):
        impact_preview("restart", "nope", _chain())
