"""Log_Analyzer: template normalization, per-window template counts, new/surging
pattern detection, a log error-rate metric and top-template queries.

``normalize`` is a pure function. ``LogAnalyzer.process`` reads new rows from the
``log_lines`` table, finalizes completed time windows and returns log-pattern
alert events. It also writes a ``log_error_rate`` sample (errors per second) per
service and window into ``metric_samples`` so the Detector can consume it.
"""
from __future__ import annotations

import math
import re
import time
from collections import defaultdict
from dataclasses import dataclass, asdict
from typing import Any, Optional

LOG_ERROR_RATE_METRIC = "log_error_rate"
LOG_PATTERN_EVENT = "log_pattern"

DEFAULT_ERROR_PATTERN = (
    r"ERROR|Exception|Traceback|refused|time(?:d)?[ -]?out|FATAL|CRITICAL|panic|unreachable"
)

# -- normalization ---------------------------------------------------------

_UUID = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
_QUOTED = re.compile(r"""(['"])([^'"\s]*[\d/\\][^'"\s]*)\1""")
_TS = re.compile(
    r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?"
    r"|\d{1,2}/[A-Za-z]{3}/\d{4}:\d{2}:\d{2}:\d{2}(?: [+-]\d{4})?"
    r"|\d{4}-\d{2}-\d{2}"
    r"|\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?"
)
_IPV6 = re.compile(r"(?<![\w:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![\w:])")
_IPV4 = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b")
_HEX = re.compile(r"\b0[xX][0-9a-fA-F]+\b|\b[0-9a-fA-F]{8,}\b")
_NUM = re.compile(r"\d+(?:\.\d+)?")


def _normalize_once(line: str) -> str:
    s = _QUOTED.sub(lambda m: f"{m.group(1)}<STR>{m.group(1)}", line)
    s = _UUID.sub("<UUID>", s)
    s = _TS.sub("<TS>", s)
    s = _IPV4.sub("<IP>", s)
    s = _IPV6.sub(lambda m: "<IP>" if any(c.isdigit() for c in m.group(0)) or m.group(0).count(":") >= 2 and len(m.group(0)) > 2 else m.group(0), s)
    s = _HEX.sub("<HEX>", s)
    s = _NUM.sub("<NUM>", s)
    return s


def normalize(line: str) -> str:
    """Map a log line to its template. Idempotent (iterated to a fixed point)."""
    s = line.strip()
    for _ in range(8):
        nxt = _normalize_once(s)
        if nxt == s:
            break
        s = nxt
    return s


# -- data types ------------------------------------------------------------

@dataclass
class LogPatternAlert:
    service: str
    template: str
    example: str
    observed: float
    baseline: float
    kind: str  # "new" | "surge"
    ts: float
    zscore: Optional[float] = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _opt(settings: Any, name: str, default: Any) -> Any:
    value = getattr(settings, name, None) if settings is not None else None
    return default if value is None else value


class LogAnalyzer:
    def __init__(
        self,
        db: Any,
        settings: Any = None,
        *,
        window_seconds: Optional[float] = None,
        zscore_threshold: Optional[float] = None,
        std_floor: Optional[float] = None,
        baseline_windows: Optional[int] = None,
        min_baseline_windows: Optional[int] = None,
        warmup_seconds: Optional[float] = None,
        min_surge_count: Optional[int] = None,
        error_pattern: Optional[str] = None,
        record_events: bool = True,
    ) -> None:
        self.db = db
        self.window = float(window_seconds or _opt(settings, "log_window_seconds", 30))
        self.z_threshold = float(zscore_threshold or _opt(settings, "zscore_threshold", 3.0))
        self.std_floor = float(std_floor if std_floor is not None else _opt(settings, "log_std_floor", 1.0))
        self.baseline_windows = int(baseline_windows or _opt(settings, "log_baseline_windows", 20))
        self.min_baseline_windows = int(
            min_baseline_windows if min_baseline_windows is not None
            else _opt(settings, "log_min_baseline_windows", 5)
        )
        self.warmup_seconds = float(
            warmup_seconds if warmup_seconds is not None
            else _opt(settings, "log_warmup_seconds", 4 * self.window)
        )
        self.min_surge_count = int(min_surge_count or _opt(settings, "log_min_surge_count", 3))
        self._error_re = re.compile(
            error_pattern or _opt(settings, "log_error_pattern", DEFAULT_ERROR_PATTERN), re.IGNORECASE
        )
        self.record_events = record_events

        self._last_id = 0
        self._last_final: Optional[int] = None  # last finalized bucket index
        # pending[bucket][service][template] -> count ; errors[bucket][service] -> count
        self._pending: dict[int, dict[str, dict[str, int]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
        self._errors: dict[int, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        self._examples: dict[tuple[str, str], str] = {}
        self._seen: dict[str, set[str]] = defaultdict(set)
        self._service_first_ts: dict[str, float] = {}
        # history[(service, template)] -> {bucket: count} (finalized)
        self._history: dict[tuple[str, str], dict[int, int]] = defaultdict(dict)

    # -- helpers ---------------------------------------------------------
    def bucket_of(self, ts: float) -> int:
        return int(math.floor(ts / self.window))

    def is_error(self, severity: str, message: str) -> bool:
        return (severity or "").lower() in ("error", "critical", "fatal") or bool(
            self._error_re.search(message or "")
        )

    # -- ingestion -------------------------------------------------------
    def ingest(self, ts: float, service: str, severity: str, message: str) -> None:
        b = self.bucket_of(ts)
        if self._last_final is not None and b <= self._last_final:
            b = self._last_final + 1  # late line: count in the next open window
        tpl = normalize(message)
        self._pending[b][service][tpl] += 1
        self._examples.setdefault((service, tpl), message)
        if self.is_error(severity, message):
            self._errors[b][service] += 1
        if service not in self._service_first_ts or ts < self._service_first_ts[service]:
            self._service_first_ts[service] = ts

    def _load_new_lines(self) -> None:
        rows = self.db.query(
            "SELECT id, ts, service, severity, message FROM log_lines WHERE id>? ORDER BY id ASC",
            (self._last_id,),
        )
        for r in rows:
            self.ingest(r["ts"], r["service"], r["severity"], r["message"])
            self._last_id = r["id"]

    # -- processing ------------------------------------------------------
    def process(self, now: Optional[float] = None) -> list[LogPatternAlert]:
        """Load new lines, finalize completed windows, return new alerts."""
        now = time.time() if now is None else now
        self._load_new_lines()
        current = self.bucket_of(now)
        alerts: list[LogPatternAlert] = []
        samples: list[tuple[float, str, str, float]] = []

        if not self._pending and self._last_final is None:
            return alerts
        if self._last_final is None:
            self._last_final = min(self._pending) - 1
        first = max(self._last_final + 1, current - 1000)
        for b in range(first, current):
            alerts.extend(self._finalize(b, samples))
            self._last_final = b
        # buckets skipped by the cap are discarded
        for b in [k for k in self._pending if k < current and k <= (self._last_final or -1)]:
            self._pending.pop(b, None)
            self._errors.pop(b, None)
        if samples:
            self.db.insert_metric_samples(samples)
        if self.record_events:
            for a in alerts:
                self.db.insert_event(a.ts, a.service, LOG_PATTERN_EVENT, a.to_dict())
        return alerts

    def _finalize(self, b: int, samples: list) -> list[LogPatternAlert]:
        alerts: list[LogPatternAlert] = []
        end_ts = (b + 1) * self.window
        start_ts = b * self.window
        data = self._pending.pop(b, {})
        errs = self._errors.pop(b, {})

        for service, templates in data.items():
            first_ts = self._service_first_ts.get(service, start_ts)
            warm = start_ts >= first_ts + self.warmup_seconds
            for tpl, count in templates.items():
                key = (service, tpl)
                hist = self._history[key]
                if tpl not in self._seen[service]:
                    if warm:
                        alerts.append(LogPatternAlert(
                            service, tpl, self._examples.get(key, tpl), float(count), 0.0, "new", end_ts))
                else:
                    a = self._check_surge(service, tpl, key, b, count, end_ts)
                    if a:
                        alerts.append(a)
                self._seen[service].add(tpl)
                hist[b] = count

        # metric samples: every known service gets a value (zero-filled)
        for service in self._service_first_ts:
            if self._service_first_ts[service] < end_ts:
                samples.append((end_ts, service, LOG_ERROR_RATE_METRIC, errs.get(service, 0) / self.window))

        # prune history
        cutoff = b - self.baseline_windows - 1
        for key in list(self._history):
            h = self._history[key]
            for old in [k for k in h if k < cutoff]:
                del h[old]
            if not h:
                del self._history[key]
        return alerts

    def _check_surge(self, service: str, tpl: str, key: tuple[str, str], b: int,
                     count: int, end_ts: float) -> Optional[LogPatternAlert]:
        first_bucket = self.bucket_of(self._service_first_ts[service])
        lo = max(first_bucket, b - self.baseline_windows)
        n = b - lo
        if n < self.min_baseline_windows or count < self.min_surge_count:
            return None
        hist = self._history.get(key, {})
        vals = [hist.get(i, 0) for i in range(lo, b)]
        mean = sum(vals) / n
        var = sum((v - mean) ** 2 for v in vals) / n
        std = max(math.sqrt(var), self.std_floor)
        z = (count - mean) / std
        if z > self.z_threshold:
            return LogPatternAlert(service, tpl, self._examples.get(key, tpl),
                                   float(count), mean, "surge", end_ts, z)
        return None

    # -- queries ---------------------------------------------------------
    def top_templates(self, service: Optional[str], start: float, end: float,
                      by: str = "count", limit: int = 10) -> list[dict[str, Any]]:
        """Top templates in [start, end] by ``count`` or ``growth``.

        growth = (count in second half + 1) / (count in first half + 1).
        """
        if by not in ("count", "growth"):
            raise ValueError("by must be 'count' or 'growth'")
        sql = "SELECT ts, service, message FROM log_lines WHERE ts>=? AND ts<=?"
        params: list[Any] = [start, end]
        if service is not None:
            sql += " AND service=?"
            params.append(service)
        sql += " ORDER BY ts ASC, id ASC"
        mid = start + (end - start) / 2
        agg: dict[tuple[str, str], dict[str, Any]] = {}
        for r in self.db.query(sql, params):
            tpl = normalize(r["message"])
            e = agg.setdefault((r["service"], tpl), {
                "service": r["service"], "template": tpl, "count": 0,
                "early": 0, "late": 0, "example": r["message"]})
            e["count"] += 1
            e["late" if r["ts"] >= mid else "early"] += 1
        out = []
        for e in agg.values():
            e["growth"] = (e["late"] + 1) / (e["early"] + 1)
            out.append(e)
        out.sort(key=lambda e: (-e[by], -e["count"], e["template"]))
        return out[:limit]
