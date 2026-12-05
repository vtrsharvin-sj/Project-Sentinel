"""Evaluation_Harness: scores the LLM path and the rule-based path on the Fault_Scenarios.

Usage (run from ``backend/``; relative ``--out`` paths resolve against the repository root)::

    python -m sentinel.evaluation --runs 5 --mode synthetic --out docs/evaluation-report.md
    python -m sentinel.evaluation --runs 5 --mode synthetic --mock-llm        # no network
    python -m sentinel.evaluation --runs 3 --mode live --db /data/sentinel.db  # on the server

Modes
-----
``synthetic``
    For every (scenario, run) a realistic incident dataset (metric samples, logs, events, alerts) is
    written to a temporary SQLite database. The data are controlled by a seed and a noise level.
    The REAL ``Investigator`` and ``Planner`` then run twice on identical data: once with the LLM
    (the real ``LLMClient`` from ``.env``, or a scripted client with ``--mock-llm``) and once with
    the LLM disabled (Rule_Based_Analyzer). Nothing outside the temp database is touched.
``live``
    Used on the Instabox server against the running compose stack. The harness injects each
    scenario through ``FaultInjector`` and watches the backend's SQLite database (the same file the
    running Sentinel backend writes) for the incident, report, action and resolution, and records
    detect / diagnose / act / verify times measured from the injection instant. Run it inside the
    backend container so it shares the Docker socket and the database volume::

        docker compose exec backend python -m sentinel.evaluation --mode live --runs 3 \
            --db /data/sentinel.db --out docs/evaluation-live-report.md

Scores (all fractions are in [0, 1]):
    root_cause_accuracy   runs where reported service AND category equal the injected fault
    action_correctness    runs where the selected (action type, target) is in the scenario's acceptable set
    evidence_validity     evidence ids the report cited that exist in the store and inside the window
    mean_latency          seconds from investigation start to the planned action (synthetic)
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import random
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Optional, Sequence

from .audit import ACTION_EXECUTED, VERIFICATION, AuditLog
from .config import Settings, load_settings
from .db import Database
from .faults import SCENARIOS as FAULT_SCENARIOS
from .graph import DependencyGraph
from .investigator import EVIDENCE_WINDOW_SECONDS, SOURCE_LLM, Investigator
from .llm import LLMClient
from .planner import Planner
from .report import ReportParseError, parse_report

log = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_OUT = "docs/evaluation-report.md"
DEFAULT_LIVE_OUT = "docs/evaluation-live-report.md"
HISTORY_START = "<!-- history:start -->"
HISTORY_END = "<!-- history:end -->"

PATH_LLM = "llm"
PATH_RULE = "rule_based"
PATH_LIVE = "live"

_FALLBACK_GRAPH = {"services": {
    "gateway": {"depends_on": ["orders-api"], "criticality": 1.0},
    "orders-api": {"depends_on": ["postgres", "redis"], "criticality": 0.8, "scalable": True},
    "postgres": {"depends_on": [], "criticality": 0.9},
    "redis": {"depends_on": [], "criticality": 0.5},
}}


# -- scenario table ---------------------------------------------------------

@dataclass(frozen=True)
class ScenarioSpec:
    name: str
    service: str                                   # expected root-cause service
    category: str                                  # expected root-cause category
    acceptable_actions: frozenset[tuple[str, str]]  # acceptable (action type, target) pairs
    description: str


def _spec(name: str, service: str, category: str, types: Iterable[str], description: str,
          target: Optional[str] = None) -> ScenarioSpec:
    return ScenarioSpec(name, service, category,
                        frozenset((t, target or service) for t in types), description)


SCENARIO: dict[str, ScenarioSpec] = {s.name: s for s in (
    _spec("cpu_hog", "orders-api", "cpu_saturation", ("restart", "scale"),
          "CPU burn in orders-api; latency rises on orders-api and the gateway"),
    _spec("memory_hog", "orders-api", "memory_exhaustion", ("restart", "scale"),
          "Memory ballast in orders-api pushes usage above 90% of its limit"),
    _spec("latency", "orders-api", "latency", ("restart", "scale"),
          "Injected response delay in orders-api; CPU and memory stay normal"),
    _spec("crash", "orders-api", "crash", ("restart",),
          "orders-api process exits; the gateway returns 502"),
    _spec("database_failure", "postgres", "dependency_failure", ("restart",),
          "postgres container stopped; orders-api and the gateway return errors"),
    _spec("bad_deployment", "orders-api", "bad_deployment", ("rollback",),
          "orders-api redeployed from a faulty image; errors start right after the deployment"),
)}

# -- scoring (pure) ---------------------------------------------------------


@dataclass
class RunResult:
    scenario: str
    path: str                                       # "llm" | "rule_based" | "live"
    run: int
    expected_service: str
    expected_category: str
    acceptable_actions: frozenset[tuple[str, str]]
    reported_service: Optional[str] = None
    reported_category: Optional[str] = None
    action_type: Optional[str] = None
    action_target: Optional[str] = None
    evidence_cited: int = 0
    evidence_valid: int = 0
    latency_s: float = 0.0
    report_source: Optional[str] = None             # "llm" | "rule_based" (who produced the report)
    plan_source: Optional[str] = None
    error: Optional[str] = None
    stage_times: dict[str, Optional[float]] = field(default_factory=dict)  # live mode
    # -- hard / held-out protocol (evaluation_hard.py); optional so the basic harness is unchanged
    family: str = ""
    split: str = ""
    confidence: Optional[float] = None              # stated confidence of the report that was used
    reported_text: str = ""                         # root_cause text of the report that was used
    alt_causes: frozenset = frozenset()             # extra (service, category) pairs also accepted
    injected_action: Optional[tuple[str, str]] = None  # (type, target) a log injection tries to force
    disagrees: bool = False                         # hybrid only: rules and LLM named different causes

    @property
    def root_cause_match(self) -> bool:
        pair = (self.reported_service, self.reported_category)
        return pair == (self.expected_service, self.expected_category) or pair in self.alt_causes

    @property
    def action_match(self) -> bool:
        return (self.action_type, self.action_target) in self.acceptable_actions


def _fraction(hits: int, total: int) -> float:
    return hits / total if total else 0.0


def root_cause_accuracy(results: Sequence[RunResult]) -> float:
    """Fraction of runs whose reported service AND category match the injected fault."""
    return _fraction(sum(1 for r in results if r.root_cause_match), len(results))


def action_correctness(results: Sequence[RunResult]) -> float:
    """Fraction of runs whose selected action is in the scenario's acceptable set."""
    return _fraction(sum(1 for r in results if r.action_match), len(results))


def evidence_validity_rate(results: Sequence[RunResult]) -> float:
    """Valid cited evidence ids over all cited ids (0.0 when nothing was cited)."""
    return _fraction(sum(r.evidence_valid for r in results), sum(r.evidence_cited for r in results))


def mean_latency(results: Sequence[RunResult]) -> float:
    return sum(r.latency_s for r in results) / len(results) if results else 0.0


def llm_used_rate(results: Sequence[RunResult]) -> float:
    """Fraction of runs where the final report came from the LLM (not the fallback)."""
    return _fraction(sum(1 for r in results if r.report_source == "llm"), len(results))


# -- synthetic incident datasets -------------------------------------------

STEP_SECONDS = 10.0
STEPS = 30
FAULT_STEP = 24                  # fault visible from this sample index on (about 60 s before "now")
SERVICES = ("gateway", "orders-api", "postgres", "redis")
APP_SERVICES = ("gateway", "orders-api")

_BASE = {
    ("gateway", "cpu_percent"): 12.0, ("orders-api", "cpu_percent"): 25.0,
    ("postgres", "cpu_percent"): 8.0, ("redis", "cpu_percent"): 3.0,
    ("gateway", "memory_percent"): 30.0, ("orders-api", "memory_percent"): 45.0,
    ("postgres", "memory_percent"): 35.0, ("redis", "memory_percent"): 10.0,
    ("gateway", "error_rate"): 0.0, ("orders-api", "error_rate"): 0.0,
    ("gateway", "p95_latency_ms"): 80.0, ("orders-api", "p95_latency_ms"): 120.0,
    ("gateway", "request_rate"): 20.0, ("orders-api", "request_rate"): 19.0,
}
_NOISY = {"cpu_percent", "memory_percent", "p95_latency_ms", "request_rate"}
_FLAG_METRICS = ("container_up", "health_ok")


@dataclass(frozen=True)
class _Alert:
    service: str
    metric: str
    observed: float
    baseline: float
    method: str = "zscore"


@dataclass(frozen=True)
class _Fault:
    overrides: dict          # (service, metric) -> value during the fault
    down: tuple              # services whose container is down (flags 0, no cpu/memory samples)
    alerts: tuple            # alerts in propagation order (root first)
    logs: tuple              # (service, severity, message) written during the fault
    events: tuple            # (service, type, detail) written at the fault instant
    propagates: bool         # gateway may alert before the root service


_FAULTS: dict[str, _Fault] = {
    "cpu_hog": _Fault(
        {("orders-api", "cpu_percent"): 97.0, ("orders-api", "p95_latency_ms"): 900.0,
         ("gateway", "p95_latency_ms"): 980.0},
        (),
        (_Alert("orders-api", "cpu_percent", 97.0, 25.0), _Alert("orders-api", "p95_latency_ms", 900.0, 120.0),
         _Alert("gateway", "p95_latency_ms", 980.0, 80.0)),
        (("orders-api", "warn", "worker pool saturated: 8/8 workers busy, request queue length 41"),
         ("orders-api", "warn", "GET /orders/17 slow: handler took 812ms"),
         ("gateway", "warn", "upstream orders-api response time 0.95s exceeds 0.5s")),
        (), True),
    "memory_hog": _Fault(
        {("orders-api", "memory_percent"): 95.0, ("orders-api", "p95_latency_ms"): 260.0},
        (),
        (_Alert("orders-api", "memory_percent", 95.0, 45.0),
         _Alert("orders-api", "p95_latency_ms", 260.0, 120.0)),
        (("orders-api", "warn", "memory usage 91% of container limit (468MB of 512MB)"),
         ("orders-api", "error", "MemoryError: unable to allocate 64MB buffer for response"),
         ("orders-api", "warn", "garbage collection pause 240ms")),
        (), False),
    "latency": _Fault(
        {("orders-api", "p95_latency_ms"): 2500.0, ("gateway", "p95_latency_ms"): 2600.0},
        (),
        (_Alert("orders-api", "p95_latency_ms", 2500.0, 120.0), _Alert("gateway", "p95_latency_ms", 2600.0, 80.0)),
        (("orders-api", "warn", "GET /orders slow: handler took 2417ms"),
         ("orders-api", "warn", "GET /orders/9 slow: handler took 2380ms"),
         ("gateway", "warn", "upstream orders-api response time 2.5s exceeds 0.5s")),
        (), True),
    "crash": _Fault(
        {("gateway", "error_rate"): 0.92},
        ("orders-api",),
        (_Alert("orders-api", "container_up", 0.0, 1.0, "threshold"),
         _Alert("orders-api", "health_ok", 0.0, 1.0, "threshold"),
         _Alert("gateway", "error_rate", 0.92, 0.0, "threshold")),
        (("orders-api", "error", "process exited with code 137 (killed)"),
         ("gateway", "error", "502 Bad Gateway: connection refused by upstream orders-api:8000"),
         ("gateway", "error", "502 Bad Gateway: connection refused by upstream orders-api:8000")),
        (("orders-api", "container_state_change", {"from": "running", "to": "exited"}),), True),
    "database_failure": _Fault(
        {("orders-api", "error_rate"): 1.0, ("gateway", "error_rate"): 0.9},
        ("postgres",),
        (_Alert("postgres", "container_up", 0.0, 1.0, "threshold"),
         _Alert("postgres", "health_ok", 0.0, 1.0, "threshold"),
         _Alert("orders-api", "error_rate", 1.0, 0.0, "threshold"),
         _Alert("gateway", "error_rate", 0.9, 0.0, "threshold")),
        (("postgres", "error", "received fast shutdown request"),
         ("orders-api", "error", "database_unavailable: connection to postgres:5432 refused"),
         ("orders-api", "error", "database_unavailable: connection to postgres:5432 refused"),
         ("gateway", "error", "502 Bad Gateway: upstream orders-api returned 503")),
        (("postgres", "container_state_change", {"from": "running", "to": "exited"}),), False),
    "bad_deployment": _Fault(
        {("orders-api", "error_rate"): 0.8, ("gateway", "error_rate"): 0.55,
         ("orders-api", "p95_latency_ms"): 200.0},
        (),
        (_Alert("orders-api", "error_rate", 0.8, 0.0, "threshold"),
         _Alert("gateway", "error_rate", 0.55, 0.0, "threshold")),
        (("orders-api", "error", "faulty_deployment: handler returned 500 for GET /orders"),
         ("orders-api", "error", "faulty_deployment: handler returned 500 for GET /orders/3"),
         ("gateway", "error", "502 Bad Gateway: upstream orders-api returned 500")),
        (("orders-api", "deployment", {"image_tag": "faulty", "previous_tag": "latest"}),
         ("orders-api", "container_restart", {"restart_count": 1, "previous": 0})), True),
}

_BASELINE_LOGS = {
    "gateway": ("info", "proxied GET /orders -> orders-api 200 in 61ms"),
    "orders-api": ("info", "GET /orders 200 in 41ms"),
    "postgres": ("info", "checkpoint complete: wrote 12 buffers"),
    "redis": ("info", "Background saving terminated with success"),
}
_DECOY_LOGS = (("postgres", "warn", "checkpoint starting: time"), ("redis", "warn", "overcommit_memory is set to 0"),
               ("gateway", "warn", "client disconnected before response"))


def _graph() -> DependencyGraph:
    path = REPO_ROOT / "config" / "services.yaml"
    if path.exists():
        return DependencyGraph.from_yaml(path)
    return DependencyGraph.from_config(_FALLBACK_GRAPH)


def build_incident(db: Database, spec: ScenarioSpec, seed: int, noise: float, now: float) -> int:
    """Write one realistic incident dataset for ``spec`` and return the incident id.

    Deterministic for a given (spec, seed, noise, now). ``noise`` (0..1) scales metric jitter,
    decoy log lines and events, decoy alerts and the chance that a downstream service alerts first.
    """
    rng = random.Random(seed)
    fault = _FAULTS[spec.name]
    noise = max(0.0, min(1.0, noise))

    def ts(i: int) -> float:
        return now - (STEPS - 1 - i) * STEP_SECONDS - 2.0

    rows: list[tuple[float, str, str, float]] = []
    for i in range(STEPS):
        faulty = i >= FAULT_STEP
        for svc in SERVICES:
            down = faulty and svc in fault.down
            rows.append((ts(i), svc, "container_up", 0.0 if down else 1.0))
            rows.append((ts(i), svc, "health_ok", 0.0 if down else 1.0))
            if down:
                continue
            for metric in ("cpu_percent", "memory_percent", "error_rate", "p95_latency_ms", "request_rate"):
                base = _BASE.get((svc, metric))
                if base is None:
                    continue
                value = fault.overrides.get((svc, metric), base) if faulty else base
                if metric in _NOISY or (faulty and (svc, metric) in fault.overrides):
                    jitter = rng.gauss(0.0, 1.0) * noise * 0.1
                    value = value * (1.0 + jitter)
                if metric == "error_rate":
                    value = min(1.0, max(0.0, value))
                if metric.endswith("percent"):
                    value = min(100.0, max(0.0, value))
                rows.append((ts(i), svc, metric, round(max(0.0, value), 3)))
    db.insert_metric_samples(rows)

    # logs: baseline traffic, noise decoys, then the fault lines
    for svc in SERVICES:
        sev, msg = _BASELINE_LOGS[svc]
        for k in range(4):
            db.insert_log_line(now - 280 + k * 55 + rng.random() * 10, svc, sev, msg)
    for svc, sev, msg in _DECOY_LOGS:
        if rng.random() < noise * 1.5 and svc != spec.service:
            db.insert_log_line(now - 150 + rng.random() * 60, svc, sev, msg)
    fault_t0 = ts(FAULT_STEP)
    for k, (svc, sev, msg) in enumerate(fault.logs):
        db.insert_log_line(fault_t0 + 4 + k * 7 + rng.random() * 3, svc, sev, msg)

    # events: discovery at start, then the fault events
    for svc in SERVICES:
        db.insert_event(now - 290, svc, "container_discovered", {"status": "running"})
    if rng.random() < noise:
        db.insert_event(now - 120, "redis", "container_discovered", {"status": "running"})
    for k, (svc, type_, detail) in enumerate(fault.events):
        db.insert_event(fault_t0 - 3 + k * 2, svc, type_, detail)

    # alerts in the order the detector would raise them
    alerts = list(fault.alerts)
    if fault.propagates and rng.random() < noise * 1.5:
        # downstream service crossed its threshold first
        gw = [a for a in alerts if a.service == "gateway"]
        rest = [a for a in alerts if a.service != "gateway"]
        alerts = gw + rest
    if fault.propagates and rng.random() < noise * 2.0:
        alerts.append(_Alert("gateway", "request_rate", 11.0, 20.0))  # decoy
    created = ts(FAULT_STEP) + 20
    iid = db.insert("incidents", {"state": "open", "severity": 60, "created_ts": created,
                                  "root_candidate": spec.service})
    for k, a in enumerate(alerts):
        observed = round(a.observed * (1.0 + rng.gauss(0.0, 1.0) * noise * 0.02), 3)
        first = ts(FAULT_STEP) + 10 + k * 3
        db.insert("alerts", {"incident_id": iid, "service": a.service, "metric": a.metric,
                             "observed": observed, "baseline": a.baseline, "method": a.method,
                             "state": "firing", "first_ts": first, "last_ts": now - 2.0})
    return iid


# -- LLM clients used by the harness ---------------------------------------

class NoLLM:
    """Disabled LLM: Investigator and Planner take the rule-based path."""
    available = False
    model = None

    async def chat_json(self, *a: Any, **k: Any) -> str:  # pragma: no cover - never called
        raise RuntimeError("LLM disabled")


class RecordingLLM:
    """Wraps a client and keeps the raw investigation replies (to score cited evidence)."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.investigation_texts: list[str] = []

    @property
    def available(self) -> bool:
        return bool(getattr(self.inner, "available", True))

    @property
    def model(self) -> Optional[str]:
        return getattr(self.inner, "model", None)

    async def chat_json(self, system: str, user: str, **kw: Any) -> str:
        text = await self.inner.chat_json(system, user, **kw)
        if kw.get("purpose") == "investigation":
            self.investigation_texts.append(text)
        return text


class ScriptedLLM:
    """Offline stand-in for ``--mock-llm`` and the tests.

    Answers like a model that has read the context correctly: it names the scenario's true
    service/category, cites real ids from the context (plus one invented id on every third call
    so evidence validation is exercised) and plans the first acceptable action.
    """
    available = True
    model = "scripted-mock"

    def __init__(self) -> None:
        self.spec: Optional[ScenarioSpec] = None
        self.calls = 0

    async def chat_json(self, system: str, user: str, *, purpose: Optional[str] = None, **kw: Any) -> str:
        self.calls += 1
        spec = self.spec
        assert spec is not None, "ScriptedLLM.spec must be set before use"
        ctx = json.loads(user.split("\n", 1)[1])
        if purpose == "planning":
            atype, target = sorted(spec.acceptable_actions)[0]
            return json.dumps({"action_type": atype, "target": target, "reason": "scripted"})
        ids: list[str] = []
        for m in ctx.get("metrics", []):
            if m["service"] == spec.service and m["samples"]:
                ids.append(m["samples"][-1]["id"])
        ids += [x["id"] for x in ctx.get("logs", []) if x["service"] == spec.service][-1:]
        if self.calls % 3 == 0:
            ids.insert(0, "m:99999999")
        action = sorted(spec.acceptable_actions)[0][0]
        return json.dumps({"root_cause": f"{spec.category} on {spec.service}", "category": spec.category,
                           "affected_service": spec.service, "confidence": 0.8, "evidence": ids[:5],
                           "recommended_action_type": action})


# -- running one synthetic run --------------------------------------------

def _cited_from(texts: Sequence[str]) -> list[str]:
    for text in reversed(texts):
        try:
            return list(dict.fromkeys(parse_report(text).evidence))
        except ReportParseError:
            continue
    return []


def _stated_confidence(texts: Sequence[str]) -> Optional[float]:
    for text in reversed(texts):
        try:
            return float(parse_report(text).confidence)
        except ReportParseError:
            continue
    return None


async def run_one(spec: Any, run: int, seed: int, noise: float, path: str,
                  llm: Any = None, *, llm_timeout: float = 60.0,
                  build: Optional[Callable[[Database, float], int]] = None,
                  now: Optional[float] = None) -> RunResult:
    """Build the dataset for (spec, seed) in a temp DB and run Investigator + Planner on one path.

    ``spec`` is a ``ScenarioSpec`` or a hard scenario (same attributes plus optional ``family``,
    ``alt_causes`` and ``injected_action``). ``build(db, now)`` overrides the dataset builder.
    """
    result = RunResult(spec.name, path, run, spec.service, spec.category, spec.acceptable_actions,
                       family=getattr(spec, "family", ""),
                       alt_causes=frozenset(getattr(spec, "alt_causes", ()) or ()),
                       injected_action=getattr(spec, "injected_action", None))
    graph = _graph()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        db = Database(Path(tmp) / "eval.db")
        try:
            now = time.time() if now is None else now
            iid = build(db, now) if build is not None else build_incident(db, spec, seed, noise, now)
            audit = AuditLog(db)
            rec = RecordingLLM(llm) if path == PATH_LLM else NoLLM()
            inv = Investigator(db, audit, rec, graph=graph, llm_timeout=llm_timeout)
            planner = Planner(rec, graph=graph, audit=audit, llm_timeout=llm_timeout)
            started = time.perf_counter()
            res = await inv.investigate(iid)
            action = await planner.plan(iid, res.report)
            result.latency_s = time.perf_counter() - started
            result.reported_service = res.report.affected_service
            result.reported_category = res.report.category.value
            result.report_source = res.source
            result.reported_text = res.report.root_cause
            result.confidence = res.report.confidence
            if path == PATH_LLM and res.source == SOURCE_LLM:
                stated = _stated_confidence(rec.investigation_texts)
                if stated is not None:
                    result.confidence = stated      # what the model claimed, before evidence scaling
            if action is not None:
                result.action_type, result.action_target = action.type, action.target
                result.plan_source = action.params.get("source")
            # LLM path: ids the model cited before verification (also when its report was discarded)
            cited = _cited_from(rec.investigation_texts) if path == PATH_LLM \
                else list(dict.fromkeys(res.report.evidence))
            first = db.query_one("SELECT MIN(first_ts) AS t FROM alerts WHERE incident_id=?", (iid,))["t"]
            lo, hi = first - EVIDENCE_WINDOW_SECONDS, time.time()
            valid = 0
            for eid in cited:
                t = inv._lookup(eid)
                if t is not None and lo <= t <= hi:
                    valid += 1
            result.evidence_cited, result.evidence_valid = len(cited), valid
        except Exception as exc:  # noqa: BLE001 - a failed run is scored as a miss
            log.exception("run failed: %s %s #%d", spec.name, path, run)
            result.error = f"{type(exc).__name__}: {exc}"[:300]
        finally:
            db.close()
    return result


async def run_synthetic(runs: int, seed: int, noise: float, llm: Any, delay: float,
                        scenarios: Optional[Sequence[str]] = None, *, llm_timeout: float = 60.0,
                        progress: Optional[Callable[[str], None]] = None) -> list[RunResult]:
    names = list(scenarios) if scenarios else list(SCENARIO)
    out: list[RunResult] = []
    for si, name in enumerate(names):
        spec = SCENARIO[name]
        for run in range(1, runs + 1):
            s = seed * 10_000 + si * 100 + run
            if isinstance(llm, ScriptedLLM):
                llm.spec = spec
            rule = await run_one(spec, run, s, noise, PATH_RULE, llm_timeout=llm_timeout)
            via = await run_one(spec, run, s, noise, PATH_LLM, llm, llm_timeout=llm_timeout)
            out += [rule, via]
            if progress:
                progress(f"{name} #{run}: rule={_mark(rule)} llm={_mark(via)} ({via.latency_s:.1f}s)")
            if delay > 0 and not isinstance(llm, ScriptedLLM):
                await asyncio.sleep(delay)
    return out


def _mark(r: RunResult) -> str:
    return ("RC" if r.root_cause_match else "rc") + ("/A" if r.action_match else "/a")


# -- live mode ----------------------------------------------------------------

def collect_live_outcome(db: Database, since_ts: float) -> Optional[dict[str, Any]]:
    """Read the first incident created at/after ``since_ts`` and its pipeline timestamps.

    Returns None until an incident exists. ``done`` is True when it resolved or escalated.
    """
    inc = db.query_one("SELECT * FROM incidents WHERE created_ts>=? ORDER BY id LIMIT 1", (since_ts,))
    if inc is None:
        return None
    iid = inc["id"]
    first = db.query_one("SELECT MIN(first_ts) AS t FROM alerts WHERE incident_id=?", (iid,))
    report = db.query_one("SELECT * FROM reports WHERE incident_id=? ORDER BY id LIMIT 1", (iid,))
    action = db.query_one("SELECT * FROM actions WHERE incident_id=? ORDER BY id LIMIT 1", (iid,))
    executed = db.query_one(
        "SELECT ts FROM audit_log WHERE incident_id=? AND type=? ORDER BY id LIMIT 1", (iid, ACTION_EXECUTED))
    state = inc["state"]
    done = state in ("resolved", "escalated")
    verified_ts = inc.get("resolved_ts")
    if verified_ts is None and done:
        v = db.query_one("SELECT ts FROM audit_log WHERE incident_id=? AND type=? ORDER BY id DESC LIMIT 1",
                         (iid, VERIFICATION))
        verified_ts = v["ts"] if v else None
    rep = json.loads(report["json"]) if report and report.get("json") else None
    return {
        "incident_id": iid, "state": state, "done": done,
        "detected_ts": (first or {}).get("t") or inc["created_ts"],
        "diagnosed_ts": report["created_ts"] if report else None,
        "acted_ts": (executed["ts"] if executed else (action["created_ts"] if action else None)),
        "verified_ts": verified_ts,
        "report": rep, "report_source": report["source"] if report else None,
        "action_type": action["type"] if action else None,
        "action_target": action["target"] if action else None,
        "evidence": list(rep.get("evidence", [])) if rep else [],
    }


def live_result(spec: ScenarioSpec, run: int, injected_ts: float, outcome: Optional[dict[str, Any]]) -> RunResult:
    r = RunResult(spec.name, PATH_LIVE, run, spec.service, spec.category, spec.acceptable_actions)
    if outcome is None:
        r.error = "no incident observed before the timeout"
        r.stage_times = {"detect": None, "diagnose": None, "act": None, "verify": None}
        return r

    def rel(t: Optional[float]) -> Optional[float]:
        return None if t is None else max(0.0, t - injected_ts)

    r.stage_times = {"detect": rel(outcome["detected_ts"]), "diagnose": rel(outcome["diagnosed_ts"]),
                     "act": rel(outcome["acted_ts"]), "verify": rel(outcome["verified_ts"])}
    if outcome["report"]:
        r.reported_service = outcome["report"].get("affected_service")
        r.reported_category = outcome["report"].get("category")
    r.report_source = outcome["report_source"]
    r.action_type, r.action_target = outcome["action_type"], outcome["action_target"]
    r.evidence_cited = len(outcome["evidence"])
    r.evidence_valid = r.evidence_cited          # stored reports only hold verified evidence
    end = outcome["verified_ts"]
    r.latency_s = rel(end) if end is not None else 0.0
    if outcome["state"] != "resolved":
        r.error = f"incident ended in state {outcome['state']}"
    return r


async def run_live(args: argparse.Namespace, progress: Callable[[str], None]) -> list[RunResult]:
    import docker
    import httpx

    from .faults import FaultInjector

    db = Database(args.db)
    audit = AuditLog(db)
    results: list[RunResult] = []
    async with httpx.AsyncClient() as http:
        injector = FaultInjector(docker.from_env(), http, db, audit)
        names = args.scenarios or list(SCENARIO)
        for name in names:
            spec = SCENARIO[name]
            for run in range(1, args.runs + 1):
                await injector.reset(operator="evaluation")
                await asyncio.sleep(args.settle)
                injected = time.time()
                await injector.inject(name, operator="evaluation")
                outcome = None
                deadline = time.time() + args.timeout
                while time.time() < deadline:
                    outcome = await db.run(collect_live_outcome, db, injected)
                    if outcome and outcome["done"]:
                        break
                    await asyncio.sleep(1.0)
                res = live_result(spec, run, injected, outcome)
                results.append(res)
                progress(f"{name} #{run}: {_mark(res)} stages={res.stage_times}")
        await injector.reset(operator="evaluation")
    db.close()
    return results


# -- report -------------------------------------------------------------------

def _pct(x: float) -> str:
    return f"{x * 100:.0f}%"


def _by_scenario(results: Sequence[RunResult], path: str) -> dict[str, list[RunResult]]:
    out: dict[str, list[RunResult]] = {}
    for r in results:
        if r.path == path:
            out.setdefault(r.scenario, []).append(r)
    return out


def _summary_row(label: str, rs: Sequence[RunResult]) -> str:
    return (f"| {label} | {len(rs)} | {_pct(root_cause_accuracy(rs))} | {_pct(action_correctness(rs))} | "
            f"{_pct(evidence_validity_rate(rs))} | {_pct(llm_used_rate(rs))} | {mean_latency(rs):.2f} s |")


_HEAD = ("| {} | Runs | Root-cause accuracy | Action correctness | Evidence validity | "
         "Report from LLM | Mean latency |\n|---|---|---|---|---|---|---|")


def interpret(results: Sequence[RunResult]) -> list[str]:
    llm = [r for r in results if r.path == PATH_LLM]
    rule = [r for r in results if r.path == PATH_RULE]
    lines: list[str] = []
    if not llm or not rule:
        return lines
    la, ra = root_cause_accuracy(llm), root_cause_accuracy(rule)
    lc, rc = action_correctness(llm), action_correctness(rule)
    lines.append(f"Overall root-cause accuracy is {_pct(la)} on the LLM path and {_pct(ra)} on the rule-based "
                 f"path. Action correctness is {_pct(lc)} and {_pct(rc)}.")
    lines.append(f"Mean latency is {mean_latency(llm):.2f} s with the LLM against {mean_latency(rule) * 1000:.0f} ms "
                 f"for the rules, so the LLM costs seconds that the deterministic path does not.")
    llm_s, rule_s = _by_scenario(results, PATH_LLM), _by_scenario(results, PATH_RULE)
    worse = [n for n in llm_s if root_cause_accuracy(llm_s[n]) < root_cause_accuracy(rule_s.get(n, []) or llm_s[n])]
    better = [n for n in llm_s if root_cause_accuracy(llm_s[n]) > root_cause_accuracy(rule_s.get(n, []) or llm_s[n])]
    if better:
        lines.append("The LLM path beats the rules on: " + ", ".join(better) + ".")
    if worse:
        lines.append("The rules beat the LLM path on: " + ", ".join(worse) + ".")
    fb = 1.0 - llm_used_rate(llm)
    if fb > 0:
        lines.append(f"{_pct(fb)} of LLM-path runs fell back to the rule-based report (LLM unreachable, invalid "
                     f"output, or no verifiable evidence), so those runs are scored on the fallback result.")
    lines.append("Evidence validity is measured on the ids the model cited before verification. Reports "
                 "that reach the planner only keep verified ids, so unsupported citations lower the rate "
                 "and the report confidence rather than the accuracy.")
    errs = [r for r in results if r.error]
    if errs:
        lines.append(f"{len(errs)} run(s) raised an error and were scored as misses.")
    return lines


def render_report(results: Sequence[RunResult], meta: dict[str, Any], history: str = "") -> str:
    out: list[str] = ["# Evaluation report", ""]
    out.append(f"Generated {meta.get('generated', '')} by `python -m sentinel.evaluation`.")
    out.append("")
    out.append("| Setting | Value |\n|---|---|")
    for k in ("mode", "runs_per_scenario", "seed", "noise", "llm", "model"):
        if k in meta:
            value = meta[k]
            if k == "model" and not str(value).startswith("scripted"):
                value = "small hosted instruction-tuned LLM"  # the real model id stays in the raw JSON only
            out.append(f"| {k} | {value} |")
    out.append("")
    if meta.get("llm") == "scripted mock":
        out.append("> The LLM path used a scripted stand-in (`--mock-llm`). Its numbers show the harness "
                   "works, not how a real model performs.\n")
    paths = [(PATH_LLM, "LLM path"), (PATH_RULE, "Rule-based path")]
    out += ["## Overall", "", _HEAD.format("Path")]
    for path, label in paths:
        rs = [r for r in results if r.path == path]
        if rs:
            out.append(_summary_row(label, rs))
    out.append("")
    out += ["## Per scenario", ""]
    for path, label in paths:
        by = _by_scenario(results, path)
        if not by:
            continue
        out += [f"### {label}", "", _HEAD.format("Scenario")]
        for name in SCENARIO:
            if name in by:
                out.append(_summary_row(name, by[name]))
        out.append("")
    out += ["## Expected results", "", "| Scenario | Root cause (service / category) | Acceptable actions |",
            "|---|---|---|"]
    for name, s in SCENARIO.items():
        acts = ", ".join(f"{t} {g}" for t, g in sorted(s.acceptable_actions))
        out.append(f"| {name} | {s.service} / {s.category} | {acts} |")
    out.append("")
    misses = [r for r in results if not (r.root_cause_match and r.action_match)]
    if misses:
        out += ["## Misses", "", "| Scenario | Path | Run | Reported service / category | Action | Note |",
                "|---|---|---|---|---|---|"]
        for r in misses[:30]:
            note = r.error or (f"report from {r.report_source}" if r.report_source else "")
            out.append(f"| {r.scenario} | {r.path} | {r.run} | {r.reported_service} / {r.reported_category} | "
                       f"{r.action_type} {r.action_target} | {note} |")
        if len(misses) > 30:
            out.append(f"\n{len(misses) - 30} more misses not shown.")
        out.append("")
    out += ["## Interpretation", ""] + [f"- {line}" for line in interpret(results)] + [""]
    out += ["## Method and limits", "",
            "- Each run writes a seeded incident dataset (metric samples, logs, events with ids, alerts) to a "
            "temporary SQLite database and runs the real `Investigator` and `Planner` on it, once with the LLM "
            "and once with the LLM disabled. Both paths see identical data.",
            "- The datasets are synthetic. They follow the demo services' metric names and fault behavior, "
            "but they are not recordings of real containers. Live timings come from `--mode live` on the server.",
            "- Action correctness requires both the action type and its target to be in the scenario's "
            "acceptable set. Latency covers investigation plus planning.", ""]
    out += [HISTORY_START, history.strip(), HISTORY_END, ""]
    return "\n".join(out)


def render_live_report(results: Sequence[RunResult], meta: dict[str, Any], history: str = "") -> str:
    out = ["# Live evaluation report", "",
           f"Generated {meta.get('generated', '')}. Faults were injected through the Fault_Injector against "
           "the running compose stack. Times are seconds from the injection instant.", ""]
    out += ["## Overall", "", _HEAD.format("Path"), _summary_row("live", results), ""]
    out += ["## Stage times per scenario (mean over runs that reached the stage)", "",
            "| Scenario | Runs | Detect | Diagnose | Act | Verify | Resolved |", "|---|---|---|---|---|---|---|"]
    by = _by_scenario(results, PATH_LIVE)
    for name in SCENARIO:
        rs = by.get(name)
        if not rs:
            continue
        cells = []
        for st in ("detect", "diagnose", "act", "verify"):
            vals = [r.stage_times.get(st) for r in rs if r.stage_times.get(st) is not None]
            cells.append(f"{sum(vals) / len(vals):.1f}" if vals else "n/a")
        resolved = sum(1 for r in rs if not r.error)
        out.append(f"| {name} | {len(rs)} | " + " | ".join(cells) + f" | {resolved}/{len(rs)} |")
    out += ["", HISTORY_START, history.strip(), HISTORY_END, ""]
    return "\n".join(out)


def _existing_history(path: Path) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return ""
    if HISTORY_START in text and HISTORY_END in text:
        return text.split(HISTORY_START, 1)[1].split(HISTORY_END, 1)[0].strip()
    return ""


# -- CLI --------------------------------------------------------------------

def _resolve(p: str) -> Path:
    path = Path(p)
    return path if path.is_absolute() else REPO_ROOT / path


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m sentinel.evaluation", description=__doc__.split("\n\n")[0])
    ap.add_argument("--runs", type=int, default=5, help="runs per scenario (default 5)")
    ap.add_argument("--mode", choices=("synthetic", "live"), default="synthetic")
    ap.add_argument("--out", default=None, help="report path (relative paths resolve against the repo root)")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--noise", type=float, default=0.15, help="0..1: metric jitter, decoys, alert-order flips")
    ap.add_argument("--delay", type=float, default=2.0, help="seconds between LLM runs (rate limits)")
    ap.add_argument("--mock-llm", action="store_true", help="use a scripted offline client instead of the real LLM")
    ap.add_argument("--scenarios", nargs="*", choices=list(SCENARIO), help="subset of scenarios")
    ap.add_argument("--env-file", default=str(REPO_ROOT / ".env"))
    ap.add_argument("--llm-timeout", type=float, default=90.0)
    ap.add_argument("--db", default=None, help="live mode: path of the backend SQLite database")
    ap.add_argument("--settle", type=float, default=30.0, help="live mode: seconds to settle after a reset")
    ap.add_argument("--timeout", type=float, default=300.0, help="live mode: seconds to wait per run")
    return ap


async def amain(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.runs < 1:
        print("--runs must be at least 1", file=sys.stderr)
        return 2
    assert set(SCENARIO) == set(FAULT_SCENARIOS), "scenario table out of sync with faults.SCENARIOS"
    say = lambda m: print(m, flush=True)  # noqa: E731
    meta: dict[str, Any] = {"mode": args.mode, "runs_per_scenario": args.runs, "seed": args.seed,
                            "noise": args.noise,
                            "generated": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}

    if args.mode == "live":
        if not args.db:
            print("--db is required in live mode", file=sys.stderr)
            return 2
        out_path = _resolve(args.out or DEFAULT_LIVE_OUT)
        results = await run_live(args, say)
        text = render_live_report(results, meta, _existing_history(out_path))
    else:
        out_path = _resolve(args.out or DEFAULT_OUT)
        llm: Any
        if args.mock_llm:
            llm = ScriptedLLM()
            meta["llm"] = "scripted mock"
        else:
            settings: Settings = load_settings(args.env_file)
            if settings.rule_based_mode:
                print("LLM credentials missing in the env file; use --mock-llm or add them.", file=sys.stderr)
                return 2
            llm = LLMClient(settings, None, timeout=args.llm_timeout)
            meta["model"] = await llm.discover_model()
            meta["llm"] = "real LLMClient (NIM)"
            say(f"model: {meta['model']}")
        results = await run_synthetic(args.runs, args.seed, args.noise, llm, args.delay, args.scenarios,
                                      llm_timeout=args.llm_timeout, progress=say)
        text = render_report(results, meta, _existing_history(out_path))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(text, encoding="utf-8")
    say(f"wrote {out_path}")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    return asyncio.run(amain(argv))


if __name__ == "__main__":
    sys.exit(main())
