"""Dependency_Graph: a DAG of managed services.

Edge ``A -> B`` means A depends on B. ``ancestors(s)`` are the services that
transitively depend on s; ``descendants(s)`` are what s transitively depends on.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

HEALTH_STATES = ("healthy", "degraded", "down", "unknown")


class GraphError(ValueError):
    """Invalid graph (cycle, unknown node, bad health value)."""


@dataclass(frozen=True)
class Node:
    name: str
    criticality: float = 0.5
    scalable: bool = False


class DependencyGraph:
    def __init__(self, nodes: Iterable[Node | str | tuple] = (),
                 edges: Iterable[tuple[str, str]] = ()):
        self._nodes: dict[str, Node] = {}
        self._deps: dict[str, set[str]] = {}      # A -> {B}: A depends on B
        self._dependents: dict[str, set[str]] = {}  # B -> {A}
        self._observed: set[tuple[str, str]] = set()
        self._health: dict[str, str] = {}
        for n in nodes:
            self._add_node(self._coerce(n))
        edge_list = [(a, b) for a, b in edges]
        for a, b in edge_list:
            for s in (a, b):
                if s not in self._nodes:
                    raise GraphError(f"edge references unknown service: {s}")
        for a, b in edge_list:
            self._add_edge(a, b)
        self._check_acyclic()

    # ---- construction ----
    @staticmethod
    def _coerce(n: Node | str | tuple) -> Node:
        if isinstance(n, Node):
            return n
        if isinstance(n, str):
            return Node(n)
        return Node(*n)

    def _add_node(self, node: Node) -> None:
        if node.name in self._nodes:
            return
        self._nodes[node.name] = node
        self._deps[node.name] = set()
        self._dependents[node.name] = set()
        self._health[node.name] = "unknown"

    def _add_edge(self, a: str, b: str) -> None:
        self._deps[a].add(b)
        self._dependents[b].add(a)

    def _check_acyclic(self) -> None:
        state: dict[str, int] = {}  # 1 = visiting, 2 = done

        for root in self._nodes:
            if state.get(root):
                continue
            stack = [(root, iter(sorted(self._deps[root])))]
            state[root] = 1
            while stack:
                node, it = stack[-1]
                for nxt in it:
                    if state.get(nxt) == 1:
                        raise GraphError(f"dependency cycle detected involving {node} -> {nxt}")
                    if not state.get(nxt):
                        state[nxt] = 1
                        stack.append((nxt, iter(sorted(self._deps[nxt]))))
                        break
                else:
                    state[node] = 2
                    stack.pop()

    @classmethod
    def from_config(cls, data: Mapping[str, Any]) -> DependencyGraph:
        services = data.get("services") or {}
        nodes, edges = [], []
        for name, spec in services.items():
            spec = spec or {}
            nodes.append(Node(name, float(spec.get("criticality", 0.5)),
                              bool(spec.get("scalable", False))))
            edges.extend((name, d) for d in spec.get("depends_on") or [])
        return cls(nodes, edges)

    @classmethod
    def from_yaml(cls, path: str | Path = "config/services.yaml") -> DependencyGraph:
        return cls.from_config(yaml.safe_load(Path(path).read_text(encoding="utf-8")) or {})

    # ---- queries ----
    @property
    def nodes(self) -> list[str]:
        return list(self._nodes)

    def node(self, name: str) -> Node:
        self._require(name)
        return self._nodes[name]

    @property
    def edges(self) -> list[tuple[str, str]]:
        return sorted((a, b) for a, deps in self._deps.items() for b in deps)

    def _require(self, s: str) -> None:
        if s not in self._nodes:
            raise KeyError(s)

    def _reach(self, s: str, adj: dict[str, set[str]]) -> set[str]:
        self._require(s)
        seen: set[str] = set()
        stack = list(adj[s])
        while stack:
            n = stack.pop()
            if n not in seen:
                seen.add(n)
                stack.extend(adj[n])
        return seen

    def ancestors(self, s: str) -> set[str]:
        """Services that transitively depend on s."""
        return self._reach(s, self._dependents)

    def descendants(self, s: str) -> set[str]:
        """Services s transitively depends on."""
        return self._reach(s, self._deps)

    def dependents(self, s: str) -> set[str]:
        """Impact helper: everything that transitively depends on s."""
        return self.ancestors(s)

    def related(self, a: str, b: str) -> bool:
        self._require(a)
        self._require(b)
        return a == b or b in self.ancestors(a) or b in self.descendants(a)

    def depth(self, s: str) -> int:
        """Longest path length from any service with no dependents to s."""
        self._require(s)
        memo: dict[str, int] = {}

        def d(n: str) -> int:
            if n not in memo:
                memo[n] = 1 + max((d(p) for p in self._dependents[n]), default=-1)
            return memo[n]

        return d(s)

    def deepest(self, services: Iterable[str]) -> list[str]:
        """Services with maximal depth among the given ones (sorted, deduplicated)."""
        names = sorted(set(services))
        if not names:
            return []
        depths = {n: self.depth(n) for n in names}
        top = max(depths.values())
        return [n for n in names if depths[n] == top]

    # ---- observed relationships ----
    def update_observed(self, relationships: Iterable[tuple[str, str]]) -> list[tuple[str, str]]:
        """Add observed edges (A depends on B) that keep the graph acyclic.

        Unknown services and edges that would create a cycle are ignored.
        Returns the edges actually added.
        """
        added = []
        for a, b in relationships:
            if a not in self._nodes or b not in self._nodes or a == b:
                continue
            if b in self._deps[a] or a in self.descendants(b):
                continue
            self._add_edge(a, b)
            self._observed.add((a, b))
            added.append((a, b))
        return added

    # ---- health ----
    def set_health(self, service: str, state: str) -> None:
        self._require(service)
        if state not in HEALTH_STATES:
            raise GraphError(f"invalid health state: {state}")
        self._health[service] = state

    def health(self, service: str) -> str:
        self._require(service)
        return self._health[service]

    def to_dict(self) -> dict[str, Any]:
        return {
            "nodes": [
                {"id": n.name, "criticality": n.criticality, "scalable": n.scalable,
                 "health": self._health[n.name], "depth": self.depth(n.name)}
                for n in self._nodes.values()
            ],
            "edges": [{"source": a, "target": b, "observed": (a, b) in self._observed}
                      for a, b in self.edges],
        }
