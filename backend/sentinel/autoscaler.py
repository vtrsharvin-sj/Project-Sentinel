"""Autoscaler: demand-based scaling decisions for scalable services.

``decide_scale`` is a pure function. ``Autoscaler`` reads recent metric samples and
returns scale actions as plain dicts for the Planner, Safeguards and Executor. It
never touches Docker itself.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping, Optional

from .config import Settings
from .db import Database
from .graph import DependencyGraph

SCALE_UP = "scale_up"
SCALE_DOWN = "scale_down"
NONE = "none"

CPU_METRIC = "cpu_percent"
RATE_METRIC = "request_rate"

# Request-rate thresholds (requests/second); CPU thresholds come from Settings.
DEFAULT_SCALE_UP_RPS = 100.0
DEFAULT_SCALE_DOWN_RPS = 5.0


@dataclass(frozen=True)
class ScaleDecision:
    action: str            # scale_up | scale_down | none
    target_replicas: int   # always within [min_replicas, max_replicas] when action != none
    current_replicas: int
    reason: str = ""


def _reading(r: Any) -> tuple[float, Optional[float], Optional[float]]:
    """Normalize a reading: dict (ts, cpu, request_rate) or tuple (ts, cpu, rate)."""
    if isinstance(r, Mapping):
        return float(r["ts"]), r.get("cpu"), r.get("request_rate")
    ts, cpu, rate = r
    return float(ts), cpu, rate


def decide_scale(
    readings: Iterable[Any],
    current_replicas: int,
    settings: Settings,
    *,
    scale_up_rps: float = DEFAULT_SCALE_UP_RPS,
    scale_down_rps: float = DEFAULT_SCALE_DOWN_RPS,
) -> ScaleDecision:
    """Decide whether to scale from a series of (ts, cpu, request_rate) readings.

    A breach is sustained when the history spans at least ``scale_sustain_seconds``
    and every reading in the latest ``scale_sustain_seconds`` breaches.
    Scale up: cpu > scale_up_cpu OR request_rate > scale_up_rps.
    Scale down: cpu < scale_down_cpu AND request_rate < scale_down_rps.
    Steps are one replica, clamped to [min_replicas, max_replicas].
    """
    lo, hi = settings.min_replicas, settings.max_replicas
    rows = sorted((_reading(r) for r in readings), key=lambda r: r[0])
    hold = ScaleDecision(NONE, current_replicas, current_replicas, "no sustained breach")
    if not rows:
        return hold
    latest = rows[-1][0]
    cutoff = latest - settings.scale_sustain_seconds
    if rows[0][0] > cutoff:  # history shorter than the sustain period
        return hold
    window = [r for r in rows if r[0] >= cutoff]

    def up(r) -> bool:
        return (r[1] is not None and r[1] > settings.scale_up_cpu) or \
               (r[2] is not None and r[2] > scale_up_rps)

    def down(r) -> bool:
        return (r[1] is not None and r[1] < settings.scale_down_cpu and
                r[2] is not None and r[2] < scale_down_rps)

    if all(up(r) for r in window):
        target = min(hi, max(lo, current_replicas + 1))
        if target > current_replicas:
            return ScaleDecision(SCALE_UP, target, current_replicas,
                                 f"cpu or request rate above threshold for {settings.scale_sustain_seconds}s")
        return ScaleDecision(NONE, current_replicas, current_replicas, "already at max replicas")
    if all(down(r) for r in window):
        target = min(hi, max(lo, current_replicas - 1))
        if target < current_replicas:
            return ScaleDecision(SCALE_DOWN, target, current_replicas,
                                 f"cpu and request rate below threshold for {settings.scale_sustain_seconds}s")
        return ScaleDecision(NONE, current_replicas, current_replicas, "already at min replicas")
    return hold


class Autoscaler:
    def __init__(
        self,
        db: Database,
        settings: Settings,
        graph: DependencyGraph,
        replicas_provider: Optional[Callable[[str], int]] = None,
        scale_up_rps: float = DEFAULT_SCALE_UP_RPS,
        scale_down_rps: float = DEFAULT_SCALE_DOWN_RPS,
    ) -> None:
        self.db = db
        self.settings = settings
        self.graph = graph
        self.replicas_provider = replicas_provider
        self.scale_up_rps = scale_up_rps
        self.scale_down_rps = scale_down_rps
        self._replicas: dict[str, int] = {}

    def scalable_services(self) -> list[str]:
        return [n for n in self.graph.nodes if self.graph.node(n).scalable]

    def replicas(self, service: str) -> int:
        if self.replicas_provider is not None:
            return int(self.replicas_provider(service))
        return self._replicas.get(service, self.settings.min_replicas)

    def set_replicas(self, service: str, count: int) -> None:
        """Record the replica count after an applied scale action."""
        self._replicas[service] = int(count)

    def readings(self, service: str, now: float) -> list[tuple[float, Optional[float], Optional[float]]]:
        # look back a little past the sustain period so history coverage can be established
        since = now - self.settings.scale_sustain_seconds - 2 * self.settings.collect_interval
        by_ts: dict[float, list[Optional[float]]] = {}
        for idx, metric in enumerate((CPU_METRIC, RATE_METRIC)):
            for r in self.db.query_metric_samples(service, metric, since=since, until=now):
                by_ts.setdefault(r["ts"], [None, None])[idx] = r["value"]
        return [(ts, v[0], v[1]) for ts, v in sorted(by_ts.items())]

    def evaluate(self, now: Optional[float] = None) -> list[dict[str, Any]]:
        """Scale action dicts for scalable services with a sustained breach."""
        now = time.time() if now is None else now
        out: list[dict[str, Any]] = []
        for service in self.scalable_services():
            current = self.replicas(service)
            d = decide_scale(self.readings(service, now), current, self.settings,
                             scale_up_rps=self.scale_up_rps, scale_down_rps=self.scale_down_rps)
            if d.action == NONE:
                continue
            out.append({
                "type": "scale",
                "target": service,
                "reason": d.reason,
                "source": "autoscaler",
                "direction": d.action,
                "params": {"replicas": d.target_replicas, "from_replicas": d.current_replicas},
                "dry_run": self.settings.dry_run,
                "ts": now,
            })
        return out
