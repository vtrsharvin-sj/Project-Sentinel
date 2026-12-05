"""Judge demo mode: a fixed sequence of real fault injections into the live demo containers, with per-stage timings.

``DemoRunner.run(scenario)`` resets the Demo_Environment, injects the fault, follows the
resulting incident through the audit log and returns a ``DemoResult`` (as a dict) with the
elapsed seconds of each stage (detect, diagnose, decide, act, verify, record), the total time to
recovery and a comparison with ``settings.manual_baseline_seconds``. ``status()`` returns the live
progress that the Dashboard uses for its stage timers.

The sequence (Requirements 25.1, 25.5, 25.6):

1. ``cpu_hog``          automatic restart
2. ``memory_hog``       automatic restart
3. ``database_failure`` dependency failure, postgres is restarted
4. ``bad_deployment``   needs Operator approval, the run pauses in ``awaiting_approval``
5. ``rule_based``       a CPU hog handled with the LLM switched off (restored afterwards)

``python -m sentinel.demo --scenario all|<name> [--auto-approve]`` prints the same result as a
table. It calls the Backend API (``--base-url``, ``--token``), which makes it the reproducible
demo walkthrough command (Requirement 8.11).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable, Optional, Sequence

from . import audit as audit_events

log = logging.getLogger(__name__)

STAGES = ("detect", "diagnose", "decide", "act", "verify", "record")

# scenario name -> (fault scenario to inject, llm enabled during the run, needs approval)
SCENARIO_SPECS: dict[str, dict[str, Any]] = {
    "cpu_hog": {"fault": "cpu_hog", "llm": None, "approval": False,
                "title": "CPU hog (automatic restart)"},
    "memory_hog": {"fault": "memory_hog", "llm": None, "approval": False,
                   "title": "Memory hog (automatic restart)"},
    "database_failure": {"fault": "database_failure", "llm": None, "approval": False,
                         "title": "Dependency failure (postgres restart)"},
    "bad_deployment": {"fault": "bad_deployment", "llm": None, "approval": True,
                       "title": "Bad deployment (needs Operator approval)"},
    "rule_based": {"fault": "cpu_hog", "llm": False, "approval": False,
                   "title": "Rule-based run (LLM disabled)"},
    # Not part of the guided sequence: runnable by name (smoke test, deployment checks).
    "crash": {"fault": "crash", "llm": None, "approval": False,
              "title": "Container crash (automatic restart)"},
    "latency": {"fault": "latency", "llm": None, "approval": False,
                "title": "Slow responses (automatic restart)"},
}
GUIDED_EXTRAS = ("crash", "latency")  # runnable by name, not part of the guided sequence
SEQUENCE = tuple(n for n in SCENARIO_SPECS if n not in GUIDED_EXTRAS)

OUTCOME_RESOLVED = "resolved"
OUTCOME_ESCALATED = "escalated"
OUTCOME_TIMEOUT = "timeout"
OUTCOME_AWAITING_APPROVAL = "awaiting_approval"
OUTCOME_NO_INCIDENT = "no_incident"
TERMINAL = ("resolved", "escalated")

INCIDENT_CREATED = "incident_created"      # synthetic event built from the incidents row
KNOWLEDGE_STORED = "knowledge_stored"      # synthetic event built from the knowledge row


# ----------------------------------------------------------------------------- pure helpers
def _state_change_to(ev: dict[str, Any], state: str) -> bool:
    return ev.get("type") == audit_events.STATE_CHANGE and (ev.get("payload") or {}).get("to") == state


def stage_timestamps(events: Iterable[dict[str, Any]]) -> dict[str, Optional[float]]:
    """Absolute timestamp at which each stage was completed (None while not reached).

    ``events`` are audit entries (``ts``, ``type``, ``payload``) plus the optional synthetic
    ``incident_created`` and ``knowledge_stored`` events.
    """
    evs = sorted(events, key=lambda e: e.get("ts") or 0.0)

    def first(pred: Callable[[dict[str, Any]], bool]) -> Optional[float]:
        for e in evs:
            if pred(e):
                return float(e["ts"])
        return None

    detect = first(lambda e: e.get("type") == INCIDENT_CREATED)
    diagnose = first(lambda e: e.get("type") == audit_events.AGENT_MESSAGE
                     and (e.get("payload") or {}).get("event") == "report_accepted")
    if diagnose is None:
        diagnose = first(lambda e: _state_change_to(e, "investigating")
                         and (e.get("payload") or {}).get("reason") == "report accepted")
    decide = first(lambda e: e.get("type") in (audit_events.PLANNER_DECISION, audit_events.DRY_RUN_ACTION)
                   or _state_change_to(e, "awaiting_approval") or _state_change_to(e, "remediating"))
    act = first(lambda e: e.get("type") == audit_events.ACTION_EXECUTED)
    verify = first(lambda e: e.get("type") == audit_events.VERIFICATION
                   and bool((e.get("payload") or {}).get("passed", (e.get("payload") or {}).get("resolved", True))))
    if verify is None:
        verify = first(lambda e: _state_change_to(e, "resolved"))
    resolved = first(lambda e: _state_change_to(e, "resolved"))
    record: Optional[float] = None
    if resolved is not None:
        stored = first(lambda e: e.get("type") == audit_events.RECORD_STORED)
        if stored is None:
            stored = first(lambda e: e.get("type") == KNOWLEDGE_STORED)
        record = max(resolved, stored) if stored is not None else resolved
    return {"detect": detect, "diagnose": diagnose, "decide": decide, "act": act,
            "verify": verify, "record": record}


def compute_stage_timings(events: Iterable[dict[str, Any]], start_ts: float) -> dict[str, Any]:
    """Elapsed seconds per stage, measured from the previous reached stage.

    Returns ``{"stages": {stage: seconds | None}, "marks": {stage: seconds since start | None},
    "total": seconds since start of the last reached stage | None}``. Stage durations are never
    negative: a stage whose event precedes the previous one gets 0.
    """
    ts = stage_timestamps(events)
    stages: dict[str, Optional[float]] = {}
    marks: dict[str, Optional[float]] = {}
    prev = float(start_ts)
    last: Optional[float] = None
    for name in STAGES:
        t = ts[name]
        if t is None:
            stages[name] = None
            marks[name] = None
            continue
        t = max(t, prev)
        stages[name] = round(t - prev, 3)
        marks[name] = round(t - start_ts, 3)
        prev = t
        last = t
    total = round(last - start_ts, 3) if last is not None else None
    return {"stages": stages, "marks": marks, "total": total}


def compare_to_baseline(ttr: Optional[float], baseline: float) -> dict[str, Any]:
    """Sentinel time to recovery versus the manual-response baseline."""
    baseline = float(baseline)
    if ttr is None:
        return {"baseline_seconds": baseline, "ttr_seconds": None, "saved_seconds": None,
                "percent_faster": None, "faster": None}
    saved = baseline - ttr
    pct = round(100.0 * saved / baseline, 1) if baseline > 0 else None
    return {"baseline_seconds": baseline, "ttr_seconds": round(ttr, 3),
            "saved_seconds": round(saved, 3), "percent_faster": pct, "faster": saved > 0}


@dataclass
class DemoResult:
    scenario: str
    title: str = ""
    stages: dict[str, Optional[float]] = field(default_factory=dict)
    marks: dict[str, Optional[float]] = field(default_factory=dict)
    ttr: Optional[float] = None
    source: Optional[str] = None            # llm | rule_based
    comparison: dict[str, Any] = field(default_factory=dict)
    outcome: str = OUTCOME_TIMEOUT
    incident_id: Optional[int] = None
    needs_approval: bool = False
    llm_enabled: Optional[bool] = None
    started_ts: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {"scenario": self.scenario, "title": self.title, "stages": self.stages,
                "marks": self.marks, "ttr": self.ttr, "source": self.source,
                "comparison": self.comparison, "outcome": self.outcome,
                "incident_id": self.incident_id, "needs_approval": self.needs_approval,
                "llm_enabled": self.llm_enabled, "started_ts": self.started_ts}


# ----------------------------------------------------------------------------- runner
class DemoRunner:
    """Runs guided scenarios against the live system. Implements ``api.DemoRunner``."""

    def __init__(
        self, *, faults: Any, db: Any, audit: Any, settings: Any, llm: Any = None,
        approvals: Any = None, pipeline: Any = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
        poll_interval: float = 0.5, detect_timeout: float = 60.0,
        incident_timeout: float = 300.0, approval_timeout: float = 300.0,
        auto_approve_after: Optional[float] = None, quiet_timeout: float = 150.0,
    ) -> None:
        self.quiet_timeout = quiet_timeout
        self.faults = faults
        self.db = db
        self.audit = audit
        self.settings = settings
        self.llm = llm
        self.approvals = approvals
        self.pipeline = pipeline
        self._clock = clock
        self._sleep = sleep
        self.poll_interval = poll_interval
        self.detect_timeout = detect_timeout
        self.incident_timeout = incident_timeout
        self.approval_timeout = approval_timeout
        self.auto_approve_after = auto_approve_after
        self._lock = asyncio.Lock()
        self._status: dict[str, Any] = {"running": False, "scenario": None, "results": []}

    @staticmethod
    def scenarios() -> list[str]:
        return list(SEQUENCE)

    # -- status ----------------------------------------------------------------------
    def status(self) -> dict[str, Any]:
        """Live progress: scenario, current stage, stage timings so far, finished results."""
        out = dict(self._status)
        out["sequence"] = list(SEQUENCE)
        if out.get("running") and out.get("started_ts") is not None:
            out["elapsed"] = round(max(0.0, self._clock() - out["started_ts"]), 3)
        return out

    def _set(self, **values: Any) -> None:
        self._status.update(values)

    # -- public API ------------------------------------------------------------------
    async def run(self, scenario: str) -> dict[str, Any]:
        """Run one scenario, or ``all`` for the whole sequence. Raises ValueError if unknown."""
        if scenario == "all":
            results = []
            for name in SEQUENCE:
                results.append(await self.run(name))
            return {"scenario": "all", "results": results}
        if scenario not in SCENARIO_SPECS:
            raise ValueError(f"unknown demo scenario {scenario!r}; expected 'all' or one of {list(SEQUENCE)}")
        if self._lock.locked():
            raise ValueError("a demo scenario is already running")
        async with self._lock:
            result = await self._run_one(scenario)
        data = result.to_dict()
        self._status["results"] = [*self._status.get("results", []), data][-len(SEQUENCE):]
        return data

    async def reset(self) -> dict[str, Any]:
        return await self.faults.reset(operator="demo")

    # -- one scenario ----------------------------------------------------------------
    async def _run_one(self, scenario: str) -> DemoResult:
        spec = SCENARIO_SPECS[scenario]
        result = DemoResult(scenario=scenario, title=spec["title"], needs_approval=spec["approval"])
        previous_llm = None
        toggled = False
        results = self._status.get("results", [])
        self._status = {"running": True, "scenario": scenario, "title": spec["title"],
                        "stage": "reset", "stages": {}, "marks": {}, "state": None,
                        "incident_id": None, "awaiting_approval": False, "outcome": None,
                        "started_ts": self._clock(), "results": results}
        try:
            if spec["llm"] is not None and self.llm is not None:
                previous_llm = bool(getattr(self.llm, "llm_enabled", True))
                self.llm.set_enabled(spec["llm"])
                toggled = True
            if self.llm is not None:
                result.llm_enabled = bool(getattr(self.llm, "llm_enabled", True))
            await self.faults.reset(operator="demo")
            await self._wait_no_open_incident()
            last_id = self._max_incident_id()
            start = self._clock()
            result.started_ts = start
            self._set(stage="detect", started_ts=start)
            await self.faults.inject(spec["fault"], operator="demo")
            await self._follow(result, start, last_id)
        finally:
            if toggled and self.llm is not None:
                self.llm.set_enabled(previous_llm)
            self._set(running=False, stage=None, outcome=result.outcome,
                      awaiting_approval=False)
        return result

    async def _wait_no_open_incident(self) -> None:
        """Let incidents that are still open (for example caused by a redeploy) finish first.

        A fault injected while another incident is open on the same service is merged into it,
        so the run would see no new incident. Bounded by ``quiet_timeout``; after that the
        scenario starts anyway.
        """
        deadline = self._clock() + self.quiet_timeout
        while self._clock() < deadline:
            row = self.db.query_one(
                "SELECT COUNT(*) AS n FROM incidents WHERE state NOT IN ('resolved','escalated')")
            # A detector alert that is still active (for example one left by an escalated
            # incident) is only *updated* by the new breach, so no new incident would open.
            # SLO burn-rate and prediction alerts span long windows and are not waited for.
            alerts = self.db.query_one(
                "SELECT COUNT(*) AS n FROM alerts WHERE state='active' "
                "AND method NOT IN ('burn_rate','prediction')")
            if not int((row or {}).get("n") or 0) and not int((alerts or {}).get("n") or 0):
                return
            self._set(stage="waiting for open incidents and active alerts to clear")
            await self._sleep(self.poll_interval)

    def _max_incident_id(self) -> int:
        row = self.db.query_one("SELECT MAX(id) AS m FROM incidents")
        return int((row or {}).get("m") or 0)

    def _events(self, incident: dict[str, Any]) -> list[dict[str, Any]]:
        evs = list(self.audit.query(incident_id=incident["id"], limit=2000))
        evs.append({"ts": incident["created_ts"], "type": INCIDENT_CREATED, "payload": None})
        try:
            k = self.db.query_one("SELECT * FROM knowledge WHERE incident_id=? ORDER BY id DESC LIMIT 1",
                                  (incident["id"],))
        except Exception:  # noqa: BLE001
            k = None
        if k:
            ts = next((k[c] for c in ("created_ts", "ts") if k.get(c)), None)
            if ts is not None:
                evs.append({"ts": ts, "type": KNOWLEDGE_STORED, "payload": None})
        return evs

    @staticmethod
    def _source(events: Sequence[dict[str, Any]]) -> Optional[str]:
        for e in events:
            p = e.get("payload") or {}
            if e.get("type") == audit_events.AGENT_MESSAGE and p.get("event") == "report_accepted":
                return p.get("source")
        return None

    def _publish_progress(self, incident: dict[str, Any], events: list[dict[str, Any]], start: float) -> dict[str, Any]:
        timing = compute_stage_timings(events, start)
        stage = next((s for s in STAGES if timing["stages"][s] is None), None)
        self._set(stage=stage, stages=timing["stages"], marks=timing["marks"], state=incident["state"],
                  incident_id=incident["id"], awaiting_approval=incident["state"] == "awaiting_approval")
        return timing

    async def _follow(self, result: DemoResult, start: float, last_id: int) -> None:
        baseline = float(self.settings.manual_baseline_seconds)
        incident: Optional[dict[str, Any]] = None
        approval_seen: Optional[float] = None
        deadline = start + self.detect_timeout
        while True:
            now = self._clock()
            if incident is None:
                incident = self.db.query_one(
                    "SELECT * FROM incidents WHERE id>? ORDER BY id LIMIT 1", (last_id,))
                if incident is not None:
                    deadline = start + self.incident_timeout
                elif now >= deadline:
                    result.outcome = OUTCOME_NO_INCIDENT
                    result.comparison = compare_to_baseline(None, baseline)
                    return
            if incident is not None:
                incident = self.db.get("incidents", incident["id"]) or incident
                events = self._events(incident)
                timing = self._publish_progress(incident, events, start)
                result.incident_id = incident["id"]
                result.stages, result.marks = timing["stages"], timing["marks"]
                result.source = self._source(events)
                state = incident["state"]
                if state in TERMINAL:
                    result.outcome = state
                    if state == "resolved":
                        result.ttr = timing["total"]
                    result.comparison = compare_to_baseline(result.ttr, baseline)
                    return
                if state == "awaiting_approval":
                    approval_seen = approval_seen if approval_seen is not None else now
                    deadline = max(deadline, approval_seen + self.approval_timeout)
                    if (self.auto_approve_after is not None and self.approvals is not None
                            and now - approval_seen >= self.auto_approve_after):
                        self._auto_approve(incident["id"])
                else:
                    approval_seen = None
            if now >= deadline:
                paused = incident is not None and incident["state"] == "awaiting_approval"
                result.outcome = OUTCOME_AWAITING_APPROVAL if paused else OUTCOME_TIMEOUT
                result.comparison = compare_to_baseline(None, baseline)
                return
            await self._sleep(self.poll_interval)

    def _auto_approve(self, incident_id: int) -> None:
        for a in self.approvals.list_pending():
            if getattr(a, "incident_id", None) == incident_id:
                try:
                    self.approvals.approve(a.id, "demo-auto-approve")
                except Exception:  # noqa: BLE001
                    log.exception("auto approval of %s failed", a.id)


# ----------------------------------------------------------------------------- CLI output
def _fmt(v: Optional[float]) -> str:
    return "-" if v is None else f"{v:.1f}s"


def format_result(res: dict[str, Any]) -> str:
    """Per-stage table plus the comparison line for one result dict."""
    lines = [f"Scenario: {res.get('scenario')}  {res.get('title') or ''}".rstrip(),
             f"  {'stage':<10}{'elapsed':>10}{'at':>10}", f"  {'-' * 30}"]
    stages, marks = res.get("stages") or {}, res.get("marks") or {}
    for s in STAGES:
        lines.append(f"  {s:<10}{_fmt(stages.get(s)):>10}{_fmt(marks.get(s)):>10}")
    cmp_ = res.get("comparison") or {}
    lines.append(f"  total time to recovery: {_fmt(res.get('ttr'))}   source: {res.get('source') or '-'}"
                 f"   outcome: {res.get('outcome')}")
    if cmp_.get("ttr_seconds") is not None:
        pct = cmp_.get("percent_faster")
        lines.append(f"  manual baseline: {_fmt(cmp_.get('baseline_seconds'))}   saved: "
                     f"{_fmt(cmp_.get('saved_seconds'))}" + (f" ({pct}% faster)" if pct is not None else ""))
    else:
        lines.append(f"  manual baseline: {_fmt(cmp_.get('baseline_seconds'))}   no recovery to compare")
    return "\n".join(lines)


def format_summary(results: Sequence[dict[str, Any]]) -> str:
    lines = ["Summary", f"  {'scenario':<18}{'outcome':<20}{'source':<12}{'ttr':>9}{'baseline':>10}",
             f"  {'-' * 69}"]
    for r in results:
        c = r.get("comparison") or {}
        lines.append(f"  {r.get('scenario', ''):<18}{r.get('outcome', ''):<20}{(r.get('source') or '-'):<12}"
                     f"{_fmt(r.get('ttr')):>9}{_fmt(c.get('baseline_seconds')):>10}")
    done = [r for r in results if r.get("ttr") is not None]
    if done:
        mean = sum(r["ttr"] for r in done) / len(done)
        base = (done[0].get("comparison") or {}).get("baseline_seconds")
        lines.append(f"  mean time to recovery {_fmt(mean)} over {len(done)} of {len(results)} scenarios"
                     + (f", manual baseline {_fmt(base)}" if base else ""))
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m sentinel.demo",
                                 description="Inject real faults into the live demo containers, follow Sentinel's response and print stage timings.")
    ap.add_argument("--scenario", default="all", help=f"all or one of {', '.join(SEQUENCE)} (default all)")
    ap.add_argument("--auto-approve", action="store_true",
                    help="approve the pending approval of the bad_deployment scenario automatically")
    ap.add_argument("--approve-after", type=float, default=5.0,
                    help="seconds to wait in awaiting_approval before auto-approving (default 5)")
    ap.add_argument("--base-url", default=os.environ.get("SENTINEL_URL", "http://localhost:8000"))
    ap.add_argument("--token", default=os.environ.get("SENTINEL_TOKEN"), help="Operator bearer token")
    ap.add_argument("--timeout", type=float, default=600.0, help="HTTP timeout per scenario in seconds")
    ap.add_argument("--json", action="store_true", help="print raw JSON results")
    ap.add_argument("--in-process", action="store_true",
                    help="run the scenarios from this process instead of the HTTP API (no token "
                         "needed). Meant for `docker compose exec backend python -m sentinel.demo "
                         "--in-process ...`: it injects faults with the container's Docker socket "
                         "and follows the live backend through the shared database, so nothing "
                         "has to be exposed or bypassed on the public endpoint. The live backend "
                         "does the detection and recovery; its LLM switch is not touched, so the "
                         "rule_based scenario is not available in this mode")
    return ap


def build_inprocess_runner() -> tuple["DemoRunner", Callable[[], None]]:
    """A DemoRunner wired to the same database and Docker socket as the running backend.

    Components are constructed but no background task is started: the running backend process
    keeps doing collection, detection and recovery. Approvals are stored in the shared database,
    which the live pipeline polls, so approving here releases the live incident.
    Returns ``(runner, close)``.
    """
    from .config import load_settings
    from .main import build_container

    container = build_container(load_settings(os.environ.get("SENTINEL_ENV_FILE", ".env"), env=os.environ))
    runner = container.demo_runner
    if runner is None:
        raise RuntimeError("demo runner could not be created")

    def close() -> None:
        for closer in reversed(list(getattr(container, "closers", []))):
            try:
                result = closer()
                if asyncio.iscoroutine(result):
                    asyncio.run(result)
            except Exception:  # noqa: BLE001
                log.debug("cleanup failed", exc_info=True)

    return runner, close


async def _api_auto_approve(client: Any, headers: dict[str, str], after: float, stop: asyncio.Event) -> None:
    seen: dict[int, float] = {}
    loop = asyncio.get_running_loop()
    while not stop.is_set():
        try:
            resp = await client.get("/api/approvals", headers=headers)
            for a in resp.json() if resp.status_code == 200 else []:
                aid = a.get("id")
                first = seen.setdefault(aid, loop.time())
                if loop.time() - first >= after:
                    await client.post(f"/api/approvals/{aid}/approve", headers=headers)
        except Exception as exc:  # noqa: BLE001
            log.debug("auto-approve poll failed: %s", exc)
        try:
            await asyncio.wait_for(stop.wait(), 1.0)
        except asyncio.TimeoutError:
            pass


async def run_via_api(args: argparse.Namespace, out: Callable[[str], None] = print,
                      client: Any = None) -> list[dict[str, Any]]:
    """Run the requested scenarios through ``POST /api/demo/run`` and print each result."""
    import httpx

    names = list(SEQUENCE) if args.scenario == "all" else [args.scenario]
    headers = {"Authorization": f"Bearer {args.token}"} if args.token else {}
    own = client is None
    client = client or httpx.AsyncClient(base_url=args.base_url, timeout=args.timeout)
    results: list[dict[str, Any]] = []
    try:
        for name in names:
            stop = asyncio.Event()
            helper = None
            if args.auto_approve and SCENARIO_SPECS.get(name, {}).get("approval"):
                helper = asyncio.create_task(_api_auto_approve(client, headers, args.approve_after, stop))
            out(f"Running {name} ...")
            try:
                resp = await client.post("/api/demo/run", json={"scenario": name}, headers=headers)
            finally:
                stop.set()
                if helper:
                    await helper
            if resp.status_code != 200:
                raise RuntimeError(f"{name}: HTTP {resp.status_code} {resp.text[:200]}")
            res = resp.json().get("stages") or {}
            results.append(res)
            out(json.dumps(res, indent=2) if args.json else format_result(res))
    finally:
        if own:
            await client.aclose()
    if not args.json and len(results) > 1:
        out(format_summary(results))
    return results


def main(argv: Optional[Sequence[str]] = None, runner: Optional[DemoRunner] = None,
         out: Callable[[str], None] = print) -> int:
    """CLI entry point. Pass ``runner`` to run in-process, otherwise the API is called."""
    args = build_parser().parse_args(argv)
    if args.scenario != "all" and args.scenario not in SCENARIO_SPECS:
        out(f"unknown scenario {args.scenario!r}; use all or one of {', '.join(SEQUENCE)}")
        return 2
    close: Optional[Callable[[], None]] = None
    if args.in_process and runner is None:
        runner, close = build_inprocess_runner()
        # The live backend's LLM switch is in its own memory and cannot be reached from here.
        # rule_based is therefore only meaningful when the backend itself has no LLM
        # credentials (scripts/e2e_live.sh starts it that way for that scenario).
        backend_rule_based = not bool(getattr(runner.llm, "has_credentials", True))
        if args.scenario == "rule_based" and not backend_rule_based:
            out("rule_based in-process needs a backend without LLM credentials "
                "(see scripts/e2e_live.sh), or use the API mode")
            close()
            return 2
    try:
        if runner is not None:
            if args.auto_approve:
                runner.auto_approve_after = args.approve_after
            names = list(SEQUENCE) if args.scenario == "all" else [args.scenario]
            if close is not None and not backend_rule_based:  # cannot switch the live LLM off
                names = [n for n in names if n != "rule_based"]

            async def go() -> list[dict[str, Any]]:
                res = []
                for n in names:
                    out(f"Running {n} ...")
                    r = await runner.run(n)
                    res.append(r)
                    out(json.dumps(r, indent=2) if args.json else format_result(r))
                return res

            results = asyncio.run(go())
            if not args.json and len(results) > 1:
                out(format_summary(results))
        else:
            results = asyncio.run(run_via_api(args, out))
    except Exception as exc:  # noqa: BLE001
        out(f"demo failed: {exc}")
        return 1
    finally:
        if close is not None:
            close()
    return 0 if all(r.get("outcome") == OUTCOME_RESOLVED for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
