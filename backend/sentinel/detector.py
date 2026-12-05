"""Detector: rolling z-score, EWMA and rule-based anomaly detection.

``DetectorCore`` is pure (no I/O, no clock; time comes from sample timestamps).
``Detector`` wraps it with SQLite persistence of alerts.

Behaviour (Requirements 2.1-2.4, 2.7-2.10):
* z-score / EWMA run per (service, metric) once the metric has at least
  ``min_samples`` (30) historical samples, and only for STAT_METRICS.
* A z-score alert needs ``zscore_consecutive`` (3) consecutive breaches.
* Rules always apply; for metrics with fewer than 30 samples only rules apply.
* One active alert per (service, metric); further breaches update it.
* An active alert clears after ``clear_after`` (5) consecutive in-threshold samples.
"""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Deque, Iterable, Literal, Optional

from .models import Alert, MetricSample

STAT_METRICS = frozenset(
    {"cpu_percent", "memory_percent", "request_rate", "error_rate", "p95_latency_ms"}
)

MIN_SAMPLES = 30
ZSCORE_CONSECUTIVE = 3
HEALTH_FAIL_CYCLES = 3
CLEAR_AFTER = 5
ERROR_RATE_LIMIT = 0.05
CPU_LIMIT = 90.0
CPU_SUSTAIN_SECONDS = 30.0
MEMORY_LIMIT = 90.0
EWMA_ALPHA = 0.2
WINDOW_SIZE = 120
MIN_STD_ABS = 1e-3          # absolute std floor (zero-variance guard)
MIN_STD_REL = 0.05          # std floor relative to |mean|
MAX_QUARANTINE = 60         # breaching samples kept out of the baseline

# Minimum absolute deviation from the baseline before a statistical method counts a sample
# as a breach. Without it a quiet metric (CPU at 8 %, std 1) breaches on normal jitter: on the
# live server orders-api CPU 13.8 % vs EWMA 8.9 % opened an incident and triggered a scale-out.
MIN_DEVIATION = {
    "cpu_percent": 20.0,        # percentage points
    "memory_percent": 10.0,     # percentage points
    "p95_latency_ms": 100.0,    # ms
    "error_rate": 0.02,         # fraction
    "request_rate": 5.0,        # requests per second
}

EventKind = Literal["raised", "updated", "cleared"]


@dataclass
class AlertEvent:
    kind: EventKind
    alert: Alert


@dataclass
class _KeyState:
    window: Deque[float] = field(default_factory=lambda: deque(maxlen=WINDOW_SIZE))
    ewma: Optional[float] = None
    z_streak: int = 0
    quarantined: int = 0
    health_fail: int = 0
    cpu_over_since: Optional[float] = None
    ok_streak: int = 0
    alert: Optional[Alert] = None


def rule_breached(metric: str, value: float) -> bool:
    """Instantaneous rule threshold check (no sustain/consecutive logic)."""
    if metric == "container_up" or metric == "health_ok":
        return value == 0
    if metric == "error_rate":
        return value > ERROR_RATE_LIMIT
    if metric == "cpu_percent":
        return value > CPU_LIMIT
    if metric == "memory_percent":
        return value > MEMORY_LIMIT
    return False


def _rule_limit(metric: str) -> float:
    return {"container_up": 1.0, "health_ok": 1.0, "error_rate": ERROR_RATE_LIMIT,
            "cpu_percent": CPU_LIMIT, "memory_percent": MEMORY_LIMIT}.get(metric, 0.0)


def _mean_std(values: Iterable[float], min_std_abs: float, min_std_rel: float) -> tuple[float, float]:
    vals = list(values)
    n = len(vals)
    mean = sum(vals) / n
    var = sum((x - mean) ** 2 for x in vals) / n
    std = max(math.sqrt(var), min_std_abs, min_std_rel * abs(mean))
    return mean, std


class DetectorCore:
    def __init__(self, zscore_threshold: float = 3.0, ewma_band: float = 0.5, *,
                 min_samples: int = MIN_SAMPLES, zscore_consecutive: int = ZSCORE_CONSECUTIVE,
                 clear_after: int = CLEAR_AFTER, window_size: int = WINDOW_SIZE,
                 ewma_alpha: float = EWMA_ALPHA, min_std_abs: float = MIN_STD_ABS,
                 min_std_rel: float = MIN_STD_REL) -> None:
        self.zscore_threshold = zscore_threshold
        self.ewma_band = ewma_band
        self.min_samples = min_samples
        self.zscore_consecutive = zscore_consecutive
        self.clear_after = clear_after
        self.window_size = window_size
        self.ewma_alpha = ewma_alpha
        self.min_std_abs = min_std_abs
        self.min_std_rel = min_std_rel
        self._states: dict[tuple[str, str], _KeyState] = {}

    # -- state access ----------------------------------------------------
    def _state(self, service: str, metric: str) -> _KeyState:
        key = (service, metric)
        st = self._states.get(key)
        if st is None:
            st = _KeyState(window=deque(maxlen=self.window_size))
            self._states[key] = st
        return st

    def sample_count(self, service: str, metric: str) -> int:
        st = self._states.get((service, metric))
        return len(st.window) if st else 0

    def active_alerts(self) -> list[Alert]:
        return [s.alert for s in self._states.values() if s.alert is not None]

    def active_alert(self, service: str, metric: str) -> Optional[Alert]:
        st = self._states.get((service, metric))
        return st.alert if st else None

    def restore_alert(self, alert: Alert) -> None:
        self._state(alert.service, alert.metric).alert = alert

    def feed_history(self, service: str, metric: str, value: float) -> None:
        """Add a historical sample to the baseline without evaluating it."""
        if metric not in STAT_METRICS:
            return
        st = self._state(service, metric)
        st.window.append(value)
        st.ewma = value if st.ewma is None else (
            self.ewma_alpha * value + (1 - self.ewma_alpha) * st.ewma)

    # -- statistics ------------------------------------------------------
    def _stats(self, st: _KeyState) -> Optional[tuple[float, float]]:
        if len(st.window) < self.min_samples:
            return None
        return _mean_std(st.window, self.min_std_abs, self.min_std_rel)

    def zscore(self, service: str, metric: str, value: float) -> Optional[float]:
        if metric not in STAT_METRICS:
            return None
        st = self._states.get((service, metric))
        stats = self._stats(st) if st else None
        if stats is None:
            return None
        mean, std = stats
        return (value - mean) / std

    def _ewma_breach(self, st: _KeyState, value: float, std: float, metric: str = "") -> bool:
        if st.ewma is None:
            return False
        dev = value - st.ewma
        return (dev > self.ewma_band * abs(st.ewma) and dev > 2 * std
                and dev > MIN_DEVIATION.get(metric, 0.0))

    def _z_breach(self, metric: str, value: float, mean: float, std: float) -> bool:
        return (abs((value - mean) / std) > self.zscore_threshold
                and abs(value - mean) > MIN_DEVIATION.get(metric, 0.0))

    def is_within_threshold(self, service: str, metric: str, value: float) -> bool:
        """True if ``value`` would not be considered a breach right now."""
        if rule_breached(metric, value):
            return False
        st = self._states.get((service, metric))
        stats = self._stats(st) if (st and metric in STAT_METRICS) else None
        if stats is None:
            return True
        mean, std = stats
        if self._z_breach(metric, value, mean, std):
            return False
        return not self._ewma_breach(st, value, std, metric)

    # -- evaluation ------------------------------------------------------
    def process(self, sample: MetricSample) -> list[AlertEvent]:
        service, metric, v, ts = sample.service, sample.metric, sample.value, sample.ts
        if metric == "collection_failure":
            return []
        st = self._state(service, metric)
        is_stat = metric in STAT_METRICS
        stats = self._stats(st) if is_stat else None

        trigger_method: Optional[str] = None
        baseline: Optional[float] = stats[0] if stats else None
        bad = False

        # rules
        rule_bad = rule_breached(metric, v)
        rule_trigger = False
        if metric == "health_ok":
            st.health_fail = st.health_fail + 1 if v == 0 else 0
            rule_trigger = st.health_fail >= HEALTH_FAIL_CYCLES
        elif metric == "cpu_percent":
            if rule_bad:
                if st.cpu_over_since is None:
                    st.cpu_over_since = ts
                rule_trigger = ts - st.cpu_over_since >= CPU_SUSTAIN_SECONDS
            else:
                st.cpu_over_since = None
        else:
            rule_trigger = rule_bad
        bad = rule_bad
        if rule_trigger:
            trigger_method = "rule"
            baseline = _rule_limit(metric)

        # statistical methods (only with enough history, only suited metrics)
        stat_bad = False
        if stats is not None:
            mean, std = stats
            z_bad = self._z_breach(metric, v, mean, std)
            st.z_streak = st.z_streak + 1 if z_bad else 0
            e_bad = self._ewma_breach(st, v, std, metric)
            stat_bad = z_bad or e_bad
            bad = bad or stat_bad
            if trigger_method is None:
                if st.z_streak >= self.zscore_consecutive:
                    trigger_method, baseline = "zscore", mean
                elif e_bad:
                    trigger_method, baseline = "ewma", st.ewma
        else:
            st.z_streak = 0

        # baseline update (quarantine breaching samples so they don't mask the anomaly)
        if is_stat:
            if stat_bad and st.quarantined < MAX_QUARANTINE:
                st.quarantined += 1
            else:
                st.quarantined = 0
                self.feed_history(service, metric, v)

        # alert lifecycle
        events: list[AlertEvent] = []
        alert = st.alert
        if trigger_method is not None:
            st.ok_streak = 0
            if alert is None:
                alert = Alert(service=service, metric=metric, observed=v, baseline=baseline,
                              method=trigger_method, state="active", first_ts=ts, last_ts=ts)
                st.alert = alert
                events.append(AlertEvent("raised", alert))
            else:
                self._touch(alert, v, baseline, trigger_method, ts)
                events.append(AlertEvent("updated", alert))
        elif alert is not None:
            if bad:
                st.ok_streak = 0
                self._touch(alert, v, alert.baseline, alert.method, ts)
                events.append(AlertEvent("updated", alert))
            else:
                st.ok_streak += 1
                if st.ok_streak >= self.clear_after:
                    alert.state = "cleared"
                    alert.last_ts = ts
                    st.alert = None
                    st.ok_streak = 0
                    events.append(AlertEvent("cleared", alert))
        return events

    @staticmethod
    def _touch(alert: Alert, observed: float, baseline: Optional[float], method: str,
               ts: float) -> None:
        alert.observed = observed
        alert.baseline = baseline
        alert.method = method
        alert.last_ts = ts

    def evaluate(self, samples: Iterable[MetricSample]) -> list[AlertEvent]:
        events: list[AlertEvent] = []
        for s in sorted(samples, key=lambda x: x.ts):
            events.extend(self.process(s))
        return events


class Detector:
    """DB-backed Detector: evaluates samples and persists alerts."""

    def __init__(self, db: Any, settings: Any = None) -> None:
        self.db = db
        z = getattr(settings, "zscore_threshold", 3.0)
        band = getattr(settings, "ewma_band", 0.5)
        self.core = DetectorCore(zscore_threshold=z, ewma_band=band)
        self._warmed = False

    # -- warm-up from DB -------------------------------------------------
    def _warm_up(self, before_ts: float) -> None:
        self._warmed = True
        for row in self.db.query(
                "SELECT * FROM alerts WHERE state='active' ORDER BY last_ts DESC"):
            if self.core.active_alert(row["service"], row["metric"]) is None:
                self.core.restore_alert(Alert(
                    id=row["id"], incident_id=row["incident_id"], service=row["service"],
                    metric=row["metric"], observed=row["observed"] or 0.0,
                    baseline=row["baseline"], method=row["method"] or "rule",
                    state="active", first_ts=row["first_ts"], last_ts=row["last_ts"]))
        for metric in STAT_METRICS:
            rows = self.db.query(
                "SELECT service, value FROM (SELECT * FROM metric_samples WHERE metric=? AND ts<? "
                "ORDER BY ts DESC LIMIT ?) ORDER BY ts ASC, id ASC",
                (metric, before_ts, WINDOW_SIZE * 8))
            for r in rows:
                self.core.feed_history(r["service"], metric, r["value"])

    def evaluate(self, samples: list[MetricSample]) -> list[AlertEvent]:
        if not samples:
            return []
        if not self._warmed:
            self._warm_up(min(s.ts for s in samples))
        events = self.core.evaluate(samples)
        for ev in events:
            self._persist(ev)
        return events

    def _persist(self, ev: AlertEvent) -> None:
        a = ev.alert
        values = {"observed": a.observed, "baseline": a.baseline, "method": a.method,
                  "state": a.state, "last_ts": a.last_ts}
        if ev.kind == "raised" or a.id is None:
            a.id = self.db.insert("alerts", {
                "incident_id": a.incident_id, "service": a.service, "metric": a.metric,
                "first_ts": a.first_ts, **values})
        else:
            self.db.update("alerts", a.id, values)

    # -- threshold helpers -----------------------------------------------
    def is_within_threshold(self, service: str, metric: str, value: float) -> bool:
        return self.core.is_within_threshold(service, metric, value)

    def active_alerts(self) -> list[Alert]:
        return self.core.active_alerts()
