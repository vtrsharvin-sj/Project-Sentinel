"""Repeatable recovery proof driver (task 19.1).

Runs Fault_Scenarios one after another against the live stack, from inside the backend container::

    docker compose exec -T backend python -u -m sentinel.proof_runner \\
        --scenario cpu_hog --path llm --runs 5 --label final

Each run

1. resets the Demo_Environment and waits until the stack is quiet (no open incident, no active
   detector alert, no replica, every managed container healthy at the baseline image, the gateway
   answers);
2. injects the fault with the in-process ``DemoRunner`` (the live backend detects, diagnoses,
   decides, acts and verifies; only a ``bad_deployment`` approval is granted automatically),
   under a hard timeout;
3. checks the end state **independently of Sentinel's Verifier**: Docker state and health of every
   managed container, baseline image, no active fault, CPU and memory of orders-api, and real HTTP
   requests through the gateway.

One JSON line ``PROOF_RESULT {...}`` is printed per finished run (flushed immediately), so the
caller can persist results incrementally (``scripts/recovery_proof.sh``). Pure helpers
(``independent_verdict``, ``cpu_percent``, ``run_record``) are unit tested.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import statistics
import sys
import time
from typing import Any, Callable, Optional, Sequence

from . import audit as audit_events
from .demo import SCENARIO_SPECS, STAGES

log = logging.getLogger(__name__)

RESULT_PREFIX = "PROOF_RESULT "
PATHS = ("llm", "rule")
MANAGED_LABEL = "sentinel.managed"
REPLICA_LABEL = "sentinel.replica_of"
APP_NETWORK = "sentinel-app"
GATEWAY_URL = "http://gateway:8000"
ORDERS_URL = "http://orders-api:8000"
CORE_SERVICES = ("gateway", "orders-api", "postgres", "redis")
CPU_LIMIT_PERCENT = 50.0        # orders-api idles at 5-15 %; a hog burns a full core
MEMORY_LIMIT_FRACTION = 0.7     # of the container memory limit
PROBE_REQUESTS = 5
BACKEND_URL = os.environ.get("PROOF_BACKEND_URL", "http://127.0.0.1:8000")


def foreign_injections(entries: Sequence[dict[str, Any]]) -> list[str]:
    """Fault injections or resets inside a run window that the run did not make itself.

    ``entries`` are the ``fault_injected`` audit rows of the window (oldest first). A run makes
    exactly one reset followed by one injection; anything else (for example a demo started from
    the dashboard meanwhile, which resets and injects too) is interference, reported as
    ``"<scenario> by <operator>"``.
    """
    own = {"reset": 1, "fault": 1}
    out = []
    for e in entries:
        scen = (e.get("payload") or {}).get("scenario")
        kind = "reset" if scen == "reset" else "fault"
        if own[kind] > 0 and (kind == "reset" or own["reset"] == 0):
            own[kind] -= 1
            continue
        out.append(f"{scen} by {e.get('operator')}")
    return out


# ----------------------------------------------------------------------------- pure helpers
def cpu_percent(stats: dict[str, Any]) -> Optional[float]:
    """CPU use in percent of one core from one Docker stats sample (None when not computable)."""
    try:
        cur, pre = stats["cpu_stats"], stats["precpu_stats"]
        cpu_delta = cur["cpu_usage"]["total_usage"] - pre["cpu_usage"]["total_usage"]
        sys_delta = cur["system_cpu_usage"] - pre["system_cpu_usage"]
        cpus = cur.get("online_cpus") or len(cur["cpu_usage"].get("percpu_usage") or []) or 1
    except (KeyError, TypeError):
        return None
    if sys_delta <= 0 or cpu_delta < 0:
        return None
    return round(100.0 * cpu_delta / sys_delta * cpus, 1)


def independent_verdict(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Judge an end-state snapshot. Returns ``{"healthy": bool, "failed": [str], "checks": {..}}``.

    ``snapshot`` holds: ``containers`` {name: {running, health, tag, faulty_env, on_app_network}},
    ``replicas`` [names], ``active_faults`` {container: dict}, ``cpu_percent``,
    ``memory_fraction`` (orders-api), ``http`` {statuses: [int], ready: int, p95_ms}.
    """
    checks: dict[str, bool] = {}
    containers = snapshot.get("containers") or {}
    for name in CORE_SERVICES:
        c = containers.get(name) or {}
        checks[f"{name} running"] = bool(c.get("running"))
        checks[f"{name} healthy"] = c.get("health") in ("healthy", None) and bool(c.get("running"))
        checks[f"{name} on {APP_NETWORK}"] = bool(c.get("on_app_network"))
    api = containers.get("orders-api") or {}
    checks["orders-api on baseline image"] = api.get("tag") == "latest" and not api.get("faulty_env")
    checks["no scale-out replicas left"] = not snapshot.get("replicas")
    # /metrics always reports {"cpu_hog": 0, "memory_hog_mb": 0, "latency_ms": 0} when idle: judge the numbers.
    checks["no active fault flag"] = not any(
        v for faults in (snapshot.get("active_faults") or {}).values() for v in (faults or {}).values())
    cpu = snapshot.get("cpu_percent")
    checks[f"orders-api cpu below {CPU_LIMIT_PERCENT:.0f} %"] = cpu is not None and cpu < CPU_LIMIT_PERCENT
    mem = snapshot.get("memory_fraction")
    checks["orders-api memory below 70 % of limit"] = mem is not None and mem < MEMORY_LIMIT_FRACTION
    http = snapshot.get("http") or {}
    statuses = http.get("statuses") or []
    checks[f"gateway answers {PROBE_REQUESTS}/{PROBE_REQUESTS} GET /api/orders with 200"] = (
        len(statuses) == PROBE_REQUESTS and all(s == 200 for s in statuses))
    checks["gateway /api/ready 200"] = http.get("ready") == 200
    failed = [k for k, v in checks.items() if not v]
    return {"healthy": not failed, "failed": failed, "checks": checks}


def run_record(*, scenario: str, path: str, label: str, index: int, result: dict[str, Any],
               actions: list[dict[str, Any]], plan_sources: list[str], escalation_reason: Optional[str],
               independent: dict[str, Any], wall_seconds: float, setup_seconds: float,
               settle_seconds: float, started_at: float, error: Optional[str] = None) -> dict[str, Any]:
    """One flat, JSON-serialisable record of a run (the unit of docs/recovery-runs/*.jsonl)."""
    executed = [a for a in actions if a.get("status") == "executed"]
    stages = result.get("stages") or {}
    outcome = result.get("outcome")
    return {
        "label": label, "scenario": scenario, "path": path, "run": index,
        "started_at": round(started_at, 3), "incident_id": result.get("incident_id"),
        "outcome": outcome, "source": result.get("source"), "plan_sources": plan_sources,
        "detect_s": stages.get("detect"), "diagnose_s": stages.get("diagnose"),
        "decide_s": stages.get("decide"), "act_s": stages.get("act"),
        "verify_s": stages.get("verify"), "record_s": stages.get("record"),
        "ttr_s": result.get("ttr"), "wall_s": round(wall_seconds, 1),
        "actions": [f"{a['type']} {a['target']}" for a in executed],
        "actions_all": [f"{a['type']} {a['target']} ({a['status']})" for a in actions],
        "action": " > ".join(f"{a['type']} {a['target']}" for a in executed) or None,
        "escalation_reason": escalation_reason,
        "independent_healthy": bool(independent.get("healthy")),
        "independent_failed": independent.get("failed") or [],
        "independent": independent.get("snapshot"),
        "setup_s": round(setup_seconds, 1), "settle_s": round(settle_seconds, 1),
        "error": error,
    }


def summarize(values: Sequence[float]) -> dict[str, Optional[float]]:
    """median / p90 / min / max of a list of seconds (nearest-rank p90)."""
    vals = sorted(float(v) for v in values)
    if not vals:
        return {"n": 0, "median": None, "p90": None, "min": None, "max": None}
    rank = max(1, -(-90 * len(vals) // 100))  # ceil(0.9 n)
    return {"n": len(vals), "median": round(statistics.median(vals), 1), "p90": round(vals[rank - 1], 1),
            "min": round(vals[0], 1), "max": round(vals[-1], 1)}


# ----------------------------------------------------------------------------- live probes
class Prober:
    """Reads the real state of the stack through Docker and HTTP (no Sentinel component)."""

    def __init__(self, docker_client: Any, http_client: Any) -> None:
        self.docker = docker_client
        self.http = http_client

    def _docker_state(self) -> dict[str, Any]:
        out: dict[str, Any] = {"containers": {}, "replicas": [], "active_faults": {}}
        for c in self.docker.containers.list(all=True, filters={"label": f"{MANAGED_LABEL}=true"}):
            attrs = c.attrs or {}
            labels = (attrs.get("Config") or {}).get("Labels") or {}
            if REPLICA_LABEL in labels:
                out["replicas"].append(c.name)
                continue
            state = attrs.get("State") or {}
            ref = (attrs.get("Config") or {}).get("Image") or ""
            last = ref.rsplit("/", 1)[-1]
            env = {i.partition("=")[0]: i.partition("=")[2] for i in (attrs.get("Config") or {}).get("Env") or []}
            out["containers"][c.name] = {
                "running": bool(state.get("Running")),
                "health": (state.get("Health") or {}).get("Status"),
                "tag": last.rsplit(":", 1)[1] if ":" in last else "latest",
                "faulty_env": env.get("FAULTY") == "1",
                "on_app_network": APP_NETWORK in ((attrs.get("NetworkSettings") or {}).get("Networks") or {}),
            }
        return out

    def _orders_usage(self) -> tuple[Optional[float], Optional[float]]:
        stats: dict[str, Any] = {}
        cpu: Optional[float] = None
        for _ in range(2):  # the first sample can lack a usable precpu reading
            try:
                stats = self.docker.containers.get("orders-api").stats(stream=False)
            except Exception as exc:  # noqa: BLE001
                log.debug("stats failed: %s", exc)
                return None, None
            cpu = cpu_percent(stats)
            if cpu is not None:
                break
        mem = stats.get("memory_stats") or {}
        limit = mem.get("limit")
        used = mem.get("usage")
        frac = round(used / limit, 3) if limit and used is not None else None
        return cpu, frac

    async def snapshot(self) -> dict[str, Any]:
        snap = await asyncio.to_thread(self._docker_state)
        snap["cpu_percent"], snap["memory_fraction"] = await asyncio.to_thread(self._orders_usage)
        for name, url in (("orders-api", ORDERS_URL), ("gateway", GATEWAY_URL)):
            try:
                r = await self.http.get(f"{url}/metrics", timeout=5)
                snap["active_faults"][name] = (r.json() or {}).get("faults") or {}
            except Exception:  # noqa: BLE001
                snap["active_faults"][name] = {"unreachable": True}
        statuses: list[int] = []
        latencies: list[float] = []
        for _ in range(PROBE_REQUESTS):
            t0 = time.monotonic()
            try:
                statuses.append((await self.http.get(f"{GATEWAY_URL}/api/orders", timeout=8)).status_code)
            except Exception:  # noqa: BLE001
                statuses.append(0)
            latencies.append((time.monotonic() - t0) * 1000.0)
            await asyncio.sleep(0.2)
        try:
            ready = (await self.http.get(f"{GATEWAY_URL}/api/ready", timeout=8)).status_code
        except Exception:  # noqa: BLE001
            ready = 0
        snap["http"] = {"statuses": statuses, "ready": ready,
                        "p95_ms": round(sorted(latencies)[-1], 1)}
        return snap

    async def live_demo_running(self) -> bool:
        """True while the live backend's own demo runner (dashboard "Run demo") is busy."""
        try:
            r = await self.http.get(f"{BACKEND_URL}/api/demo/status", timeout=5)
            return bool((r.json() or {}).get("running"))
        except Exception:  # noqa: BLE001
            return False  # status unknown: the in-window interference check still catches overlaps

    async def verdict(self) -> dict[str, Any]:
        snap = await self.snapshot()
        v = independent_verdict(snap)
        v["snapshot"] = {"cpu_percent": snap.get("cpu_percent"), "memory_fraction": snap.get("memory_fraction"),
                         "http": snap.get("http"), "replicas": snap.get("replicas"),
                         "containers": snap.get("containers")}
        return v


# ----------------------------------------------------------------------------- driver
class ProofDriver:
    def __init__(self, runner: Any, prober: Prober, *, label: str, hard_timeout: float = 480.0,
                 quiet_timeout: float = 300.0, settle_timeout: float = 60.0,
                 out: Callable[[str], None] = print,
                 clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], Any] = asyncio.sleep) -> None:
        self.runner = runner
        self.prober = prober
        self.label = label
        self.hard_timeout = hard_timeout
        self.quiet_timeout = quiet_timeout
        self.settle_timeout = settle_timeout
        self.out = out
        self._clock = clock
        self._sleep = sleep

    # -- quiet ---------------------------------------------------------------------
    def _open_incidents(self) -> list[int]:
        rows = self.runner.db.query("SELECT id FROM incidents WHERE state NOT IN ('resolved','escalated')")
        return [int(r["id"]) for r in rows]

    def _active_alerts(self) -> int:
        row = self.runner.db.query_one(
            "SELECT COUNT(*) AS n FROM alerts WHERE state='active' AND method NOT IN ('burn_rate','prediction')")
        return int((row or {}).get("n") or 0)

    def _reject_pending(self) -> None:
        """A sensitive action that nobody approves must not block the next run."""
        approvals = getattr(self.runner, "approvals", None)
        if approvals is None:
            return
        for a in approvals.list_pending():
            try:
                approvals.reject(a.id, "proof-runner", "left pending by a proof run")
            except Exception:  # noqa: BLE001
                log.exception("could not reject approval %s", a.id)

    async def wait_quiet(self) -> tuple[bool, str]:
        """Reset, then wait until the stack is quiet. Returns (quiet, reason when not)."""
        deadline = self._clock() + self.quiet_timeout
        await self.runner.faults.reset(operator="proof-runner")
        why = "not checked"
        stable = 0
        while self._clock() < deadline:
            open_ids = self._open_incidents()
            alerts = self._active_alerts()
            verdict = await self.prober.verdict()
            ok_stack = verdict["healthy"]
            busy = await self.prober.live_demo_running()
            if busy:
                stable = 0
                why = "a demo started from the dashboard is running"
            elif not open_ids and not alerts and ok_stack:
                stable += 1
                if stable >= 2:
                    return True, ""
            else:
                stable = 0
                why = (f"open incidents {open_ids}" if open_ids else
                       f"{alerts} active alert(s)" if alerts else
                       "stack not healthy: " + "; ".join(verdict["failed"][:3]))
                if open_ids and any(self._pending_for(i) for i in open_ids):
                    self._reject_pending()
            await self._sleep(3.0)
        return False, why

    def _pending_for(self, incident_id: int) -> bool:
        approvals = getattr(self.runner, "approvals", None)
        return bool(approvals and any(getattr(a, "incident_id", None) == incident_id
                                      for a in approvals.list_pending()))

    # -- post-run facts --------------------------------------------------------------
    def _facts(self, incident_id: Optional[int]) -> tuple[list[dict[str, Any]], list[str], Optional[str]]:
        if incident_id is None:
            return [], [], None
        rows = self.runner.db.query(
            "SELECT type, target, status, attempt FROM actions WHERE incident_id=? ORDER BY id", (incident_id,))
        actions = [dict(r) for r in rows]
        events = list(self.runner.audit.query(incident_id=incident_id, limit=2000))
        sources = [str((e.get("payload") or {}).get("source")) for e in sorted(events, key=lambda e: e.get("ts") or 0)
                   if e.get("type") == audit_events.PLANNER_DECISION and (e.get("payload") or {}).get("source")]
        reason = None
        for e in sorted(events, key=lambda e: e.get("ts") or 0):
            p = e.get("payload") or {}
            if e.get("type") == audit_events.STATE_CHANGE and p.get("to") == "escalated":
                reason = p.get("reason") or reason
        return actions, sources, reason

    # -- one run -----------------------------------------------------------------------
    async def run_once(self, scenario: str, path: str, index: int) -> dict[str, Any]:
        t_setup = self._clock()
        quiet, why = await self.wait_quiet()
        setup = self._clock() - t_setup
        started = self._clock()
        if not quiet:
            rec = run_record(scenario=scenario, path=path, label=self.label, index=index,
                             result={"outcome": "setup_failed"}, actions=[], plan_sources=[],
                             escalation_reason=None, independent={"healthy": False, "failed": [why]},
                             wall_seconds=0.0, setup_seconds=setup, settle_seconds=0.0,
                             started_at=started, error=f"stack not quiet: {why}")
            return rec
        spec = SCENARIO_SPECS[scenario]
        self.runner.auto_approve_after = 5.0 if spec["approval"] else None
        last_id = self.runner._max_incident_id()
        error: Optional[str] = None
        try:
            result = await asyncio.wait_for(self.runner.run(scenario), timeout=self.hard_timeout)
        except asyncio.TimeoutError:
            result = {"outcome": "hard_timeout"}
            error = f"hard timeout after {self.hard_timeout:.0f} s"
        except Exception as exc:  # noqa: BLE001
            result = {"outcome": "error"}
            error = f"{type(exc).__name__}: {exc}"[:300]
        wall = self._clock() - started
        if result.get("incident_id") is None:
            row = self.runner.db.query_one("SELECT MIN(id) AS m FROM incidents WHERE id>?", (last_id,))
            if (row or {}).get("m"):
                result["incident_id"] = int(row["m"])
        # Independent end-state check; allow the stack up to settle_timeout to finish starting.
        t_settle = self._clock()
        verdict = await self.prober.verdict()
        while not verdict["healthy"] and self._clock() - t_settle < self.settle_timeout:
            await self._sleep(5.0)
            verdict = await self.prober.verdict()
        settle = self._clock() - t_settle
        actions, sources, reason = self._facts(result.get("incident_id"))
        rec = run_record(scenario=scenario, path=path, label=self.label, index=index, result=result,
                         actions=actions, plan_sources=sources, escalation_reason=reason,
                         independent=verdict, wall_seconds=wall, setup_seconds=setup,
                         settle_seconds=settle, started_at=started, error=error)
        rec["interference"] = self._interference(started - 1.0, self._clock())
        return rec

    def _interference(self, since: float, until: float) -> list[str]:
        try:
            rows = self.runner.db.query(
                "SELECT ts, operator, payload_json FROM audit_log WHERE type=? AND ts>=? AND ts<=? ORDER BY ts",
                (audit_events.FAULT_INJECTED, since, until))
        except Exception:  # noqa: BLE001
            log.exception("interference query failed")
            return ["interference check failed"]
        entries = [{"operator": r["operator"], "payload": json.loads(r["payload_json"] or "{}")} for r in rows]
        return foreign_injections(entries)

    async def run_many(self, scenario: str, path: str, runs: int, first_index: int = 1) -> list[dict[str, Any]]:
        out = []
        for i in range(first_index, first_index + runs):
            rec = await self.run_once(scenario, path, i)
            self.out(RESULT_PREFIX + json.dumps(rec, default=str))
            out.append(rec)
            if rec["outcome"] == "setup_failed":
                break  # the stack is not usable; more runs would only add noise
        return out


# ----------------------------------------------------------------------------- CLI
def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m sentinel.proof_runner",
                                 description="Run one Fault_Scenario repeatedly and print one JSON line per run.")
    ap.add_argument("--scenario", required=True, choices=sorted(SCENARIO_SPECS))
    ap.add_argument("--path", required=True, choices=PATHS,
                    help="llm: backend has LLM credentials; rule: backend started without them")
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument("--first-index", type=int, default=1)
    ap.add_argument("--label", default="run", help="batch label stored in every record (for example before/after)")
    ap.add_argument("--hard-timeout", type=float, default=480.0)
    ap.add_argument("--quiet-timeout", type=float, default=300.0)
    return ap


def main(argv: Optional[Sequence[str]] = None, out: Callable[[str], None] = print) -> int:
    args = build_parser().parse_args(argv)
    from .demo import build_inprocess_runner

    runner, close = build_inprocess_runner()
    try:
        has_creds = bool(getattr(runner.llm, "has_credentials", True))
        if (args.path == "llm") != has_creds:
            out(f"path {args.path!r} does not match the backend LLM credentials (present: {has_creds}); "
                "start the backend with or without NEXUS_API_KEY as scripts/recovery_proof.sh does")
            return 2
        prober = Prober(runner.faults.docker, runner.faults.http)
        driver = ProofDriver(runner, prober, label=args.label, hard_timeout=args.hard_timeout,
                             quiet_timeout=args.quiet_timeout, out=lambda s: out(s))
        records = asyncio.run(driver.run_many(args.scenario, args.path, args.runs, args.first_index))
    finally:
        close()
    return 0 if records and records[-1]["outcome"] != "setup_failed" else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(line_buffering=True)  # type: ignore[attr-defined]
    sys.exit(main(out=lambda s: print(s, flush=True)))
