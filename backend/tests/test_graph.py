from pathlib import Path

import pytest

from sentinel.graph import DependencyGraph, GraphError

CONFIG = Path(__file__).resolve().parents[2] / "config" / "services.yaml"


@pytest.fixture
def g():
    return DependencyGraph.from_yaml(CONFIG)


def test_loads_demo_edges(g):
    assert g.edges == [("gateway", "orders-api"), ("orders-api", "postgres"),
                       ("orders-api", "redis")]
    assert g.node("orders-api").scalable and g.node("gateway").criticality == 1.0


def test_ancestors_descendants(g):
    assert g.ancestors("postgres") == {"orders-api", "gateway"}
    assert g.descendants("gateway") == {"orders-api", "postgres", "redis"}
    assert g.dependents("orders-api") == {"gateway"}


def test_related(g):
    assert g.related("gateway", "postgres") and g.related("postgres", "gateway")
    assert g.related("redis", "redis")
    assert not g.related("postgres", "redis")


def test_depth_and_deepest(g):
    assert [g.depth(s) for s in ("gateway", "orders-api", "postgres", "redis")] == [0, 1, 2, 2]
    assert g.deepest(["gateway", "orders-api", "redis", "postgres"]) == ["postgres", "redis"]
    assert g.deepest([]) == []


def test_cycle_rejected():
    with pytest.raises(GraphError):
        DependencyGraph(["a", "b", "c"], [("a", "b"), ("b", "c"), ("c", "a")])
    with pytest.raises(GraphError):
        DependencyGraph(["a"], [("a", "a")])


def test_unknown_edge_node_rejected():
    with pytest.raises(GraphError):
        DependencyGraph(["a"], [("a", "z")])


def test_observed_edges_additive_and_acyclic(g):
    assert g.update_observed([("gateway", "redis"), ("redis", "gateway"),
                              ("gateway", "nope"), ("gateway", "orders-api")]) == [("gateway", "redis")]
    assert ("gateway", "redis") in g.edges
    assert g.depth("redis") == 2


def test_health_and_to_dict(g):
    assert g.health("redis") == "unknown"
    g.set_health("redis", "down")
    with pytest.raises(GraphError):
        g.set_health("redis", "broken")
    d = g.to_dict()
    assert {n["id"]: n["health"] for n in d["nodes"]}["redis"] == "down"
    assert {"source": "gateway", "target": "orders-api", "observed": False} in d["edges"]
