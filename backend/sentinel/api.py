"""REST routes and WebSocket for the Dashboard.

``create_app(container)`` builds the FastAPI application from an ``AppContainer`` that holds the
wired components, so tests can inject fakes. Every route lives under ``/api``.

* Reads use ``optional_operator`` (open only when ``PUBLIC_READ_ONLY`` is set), mutations always
  use ``get_operator``; the operator identity (Clerk ``sub``) is recorded in the Audit_Log.
* Errors have one shape: ``{"detail": message, "error": {"status": code, "message": message}}``.
* ``/api/ws`` streams ``{"type": metric|alert|incident|approval|audit, "ts", "data"}`` events. The
  ``Broadcaster`` is fed by the pipeline event bus, the Audit_Log and the Collector, and drops
  connections that are closed or too slow.
* Responses never contain secrets: ``GET /config`` uses ``print_config(masked=True)`` and
  ``GET /health`` only exposes availability flags.
"""
import asyncio
import inspect
import logging
import re
import time
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Literal, Optional, Protocol

from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import audit as audit_events
from . import proof as proof_module
from . import public_redact
from . import reports as reports_module
from .approvals import ApprovalNotFound, ApprovalStateError
from .auth import AuthDependencies, Operator, make_dependencies, websocket_token
from .config import Settings, print_config
from .correlator import rank_order
from .faults import FaultError, FaultRefused
from .impact import impact_preview
from .agents import agent_activity
from .metrics_export import render_metrics

log = logging.getLogger(__name__)

API_PREFIX = "/api"
ESCALATION_ACK = "escalation_ack"
TERMINAL_STATES = ("resolved", "escalated")
EVENT_TYPES = ("metric", "alert", "incident", "approval", "audit")
MAX_WINDOW_SECONDS = 24 * 3600
DEFAULT_WINDOW_SECONDS = 15 * 60
MAX_ROWS = 5000
DEFAULT_CORS_ORIGINS = ["http://localhost:5173", "http://localhost:3000"]
WS_QUEUE_SIZE = 1000
WS_POLICY_VIOLATION = 1008
_SECRET_LIKE = ("KEY", "SECRET", "TOKEN", "PASSWORD", "WEBHOOK", "URL")


# ======================================================================= container
class DemoRunner(Protocol):
    """Interface of the guided demo (implemented in the demo task).

    ``run`` may be sync or async and returns the stage timings, for example
    ``{"scenario": "cpu_hog", "stages": {"detect": 4.1, "diagnose": 2.0, ...}}``.
    ``status`` (optional) returns the state of the running or last demo.
    """

    def run(self, scenario: str) -> Any: ...


@dataclass
class AppContainer:
    settings: Settings
    db: Any
    audit: Any
    auth: Optional[AuthDependencies] = None
    graph: Any = None
    collector: Any = None
    detector: Any = None
    predictor: Any = None
    log_analyzer: Any = None
    correlator: Any = None
    investigator: Any = None
    planner: Any = None
    safeguards: Any = None
    executor: Any = None
    approvals: Any = None
    verifier: Any = None
    knowledge: Any = None
    pipeline: Any = None
    llm: Any = None
    notifier: Any = None
    faults: Any = None
    autoscaler: Any = None
    cost: Any = None
    slo: Any = None
    value: Any = None
    postmortem: Any = None
    copilot: Any = None
    reports: Any = reports_module
    docker_client: Any = None
    demo_runner: Optional[DemoRunner] = None
    cors_origins: list[str] = field(default_factory=lambda: list(DEFAULT_CORS_ORIGINS))
    clock: Callable[[], float] = time.time


def public_redact_ids(container: AppContainer) -> list[str]:
    """Model ids that must not appear in anonymous responses."""
    from .llm import DEFAULT_MODEL, FALLBACK_MODEL
    ids = [DEFAULT_MODEL, FALLBACK_MODEL, container.settings.nexus_model,
           getattr(container.llm, "model", None)]
    return [i for i in ids if isinstance(i, str) and i]


def _need(container: AppContainer, name: str) -> Any:
    component = getattr(container, name, None)
    if component is None:
        raise HTTPException(status_code=503, detail=f"{name} is not available")
    return component


# ======================================================================= broadcaster
_CLOSE = object()


class _Connection:
    def __init__(self, loop: asyncio.AbstractEventLoop, size: int) -> None:
        self.loop = loop
        self.queue: asyncio.Queue = asyncio.Queue(maxsize=size)
        self.closed = False

    def offer(self, event: Any) -> bool:
        """Queue an event; a full queue means a dead or too slow client and closes it."""
        if self.closed:
            return False
        try:
            self.queue.put_nowait(event)
            return True
        except asyncio.QueueFull:
            self.closed = True
            while not self.queue.empty():
                self.queue.get_nowait()
            self.queue.put_nowait(_CLOSE)
            return False


class Broadcaster:
    """Fan-out of events to WebSocket connections; safe to call from any thread."""

    def __init__(self, queue_size: int = WS_QUEUE_SIZE) -> None:
        self._queue_size = queue_size
        self._connections: set[_Connection] = set()

    @property
    def connection_count(self) -> int:
        return len(self._connections)

    def register(self) -> _Connection:
        conn = _Connection(asyncio.get_running_loop(), self._queue_size)
        self._connections.add(conn)
        return conn

    def unregister(self, conn: _Connection) -> None:
        conn.closed = True
        self._connections.discard(conn)

    def publish(self, event: dict[str, Any]) -> None:
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        for conn in list(self._connections):
            try:
                if conn.loop is running:
                    alive = conn.offer(event)
                    if not alive:
                        self._connections.discard(conn)
                else:
                    conn.loop.call_soon_threadsafe(self._offer_or_drop, conn, event)
            except RuntimeError:  # the connection's event loop is closed
                self._connections.discard(conn)

    def _offer_or_drop(self, conn: _Connection, event: dict[str, Any]) -> None:
        if not conn.offer(event):
            self._connections.discard(conn)


def _event(kind: str, data: Any, ts: Optional[float] = None) -> dict[str, Any]:
    return {"type": kind, "ts": ts if ts is not None else time.time(), "data": data}


# ======================================================================= request bodies
class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DryRunBody(_Body):
    enabled: bool


class LlmEnabledBody(_Body):
    enabled: bool


class FaultBody(_Body):
    scenario: str = Field(min_length=1, max_length=64)
    target: Optional[str] = Field(default=None, max_length=128)
    params: dict[str, Any] = Field(default_factory=dict)
    # Audit provenance: "ai" marks a fault that came from an AI-authored scenario. ``note`` is a
    # short summary of that scenario (at most 200 characters), never the operator's full prompt.
    source: Literal["manual", "ai"] = "manual"
    note: Optional[str] = Field(default=None, max_length=200)


class RejectBody(_Body):
    reason: str = Field(default="rejected by operator", max_length=500)


class CopilotBody(_Body):
    question: str = Field(min_length=1, max_length=2000)


class DemoBody(_Body):
    scenario: str = Field(min_length=1, max_length=64)


# ======================================================================= helpers
_WINDOW_RE = re.compile(r"^(\d+)\s*([smhd]?)$", re.IGNORECASE)
_UNITS = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}


def parse_window(value: Optional[str], default: float = DEFAULT_WINDOW_SECONDS) -> float:
    """Parse ``300``, ``5m``, ``15m`` or ``1h`` into seconds (1 s .. 24 h)."""
    if value is None or value == "":
        return float(default)
    m = _WINDOW_RE.match(value.strip())
    if not m:
        raise HTTPException(status_code=422, detail=f"invalid window {value!r}; use e.g. 5m, 15m, 1h")
    seconds = int(m.group(1)) * _UNITS[m.group(2).lower()]
    if seconds < 1 or seconds > MAX_WINDOW_SECONDS:
        raise HTTPException(status_code=422, detail="window must be between 1 second and 24 hours")
    return float(seconds)


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def _masked_config(settings: Settings) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for line in print_config(settings, masked=True).splitlines():
        key, _, value = line.partition("=")
        out[key.lower()] = value
    # operator ids and e-mail addresses are not needed by the Dashboard, only whether a list is set
    out["allowed_operators"] = f"{len(settings.allowed_operators)} configured"
    for key in list(out):
        if any(h in key.upper() for h in _SECRET_LIKE) and out[key] not in ("", "****"):
            out[key] = "****"  # defence in depth for secrets print_config does not know about
    return out


def _error_body(status: int, message: Any) -> dict[str, Any]:
    return {"detail": message, "error": {"status": status, "message": message}}


def _approval_dict(a: Any) -> dict[str, Any]:
    return asdict(a)


# ======================================================================= app factory
def create_app(container: AppContainer) -> FastAPI:
    c = container
    auth = c.auth or make_dependencies(c.settings)
    c.auth = auth
    get_operator = auth.get_operator
    optional_operator = auth.optional_operator
    broadcaster = Broadcaster()

    # -- event wiring ---------------------------------------------------------------------
    def on_pipeline_event(event: dict[str, Any]) -> None:
        kind = event.get("type")
        if kind in EVENT_TYPES:
            broadcaster.publish(_event(kind, event.get("data"), event.get("ts")))

    def on_audit(entry: dict[str, Any]) -> None:
        broadcaster.publish(_event("audit", entry, entry.get("ts")))

    def on_samples(samples: list[Any]) -> None:
        data = [s.model_dump() if hasattr(s, "model_dump") else dict(s) for s in samples]
        broadcaster.publish(_event("metric", data))

    wiring: list[tuple[Any, Callable[..., Any], str]] = []

    def wire() -> None:
        if wiring:
            return
        for comp, cb in ((c.pipeline, on_pipeline_event), (c.audit, on_audit),
                         (c.collector, on_samples)):
            if comp is not None and hasattr(comp, "subscribe"):
                comp.subscribe(cb)
                wiring.append((comp, cb, "unsubscribe"))

    def unwire() -> None:
        for comp, cb, name in wiring:
            fn = getattr(comp, name, None)
            if fn is not None:
                try:
                    fn(cb)
                except Exception:  # noqa: BLE001
                    log.exception("unsubscribe failed")
            elif hasattr(comp, "subscribers") and cb in comp.subscribers:
                comp.subscribers.remove(cb)
        wiring.clear()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        wire()
        try:
            yield
        finally:
            unwire()

    app = FastAPI(title="Project Sentinel", version="1.0", lifespan=lifespan)
    app.state.container = c
    app.state.broadcaster = broadcaster
    wire()  # also subscribe when the app is used without running the lifespan (tests)

    # Anonymous reads never carry the LLM model id (authenticated callers still get it).
    public_redact.install(app, lambda: public_redact_ids(c))

    app.add_middleware(
        CORSMiddleware, allow_origins=list(c.cors_origins), allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "OPTIONS"], allow_headers=["*"],
    )

    # -- errors ---------------------------------------------------------------------------
    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        return JSONResponse(_error_body(exc.status_code, exc.detail), status_code=exc.status_code,
                            headers=getattr(exc, "headers", None))

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [{"loc": [str(p) for p in e.get("loc", ())], "msg": e.get("msg", "invalid")}
                  for e in exc.errors()]
        body = _error_body(422, "request validation failed")
        body["error"]["fields"] = errors
        return JSONResponse(body, status_code=422)

    @app.exception_handler(Exception)
    async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error in API", exc_info=exc)
        return JSONResponse(_error_body(500, "internal server error"), status_code=500)

    # -- shared lookups -------------------------------------------------------------------
    def incident_row(iid: int) -> dict[str, Any]:
        row = c.db.get("incidents", iid)
        if row is None:
            raise HTTPException(status_code=404, detail=f"incident {iid} not found")
        return row

    def alert_rows(iid: int) -> list[dict[str, Any]]:
        return c.db.query("SELECT * FROM alerts WHERE incident_id=? ORDER BY id", (iid,))

    def build_report(iid: int) -> Any:
        incident_row(iid)
        try:
            return _need(c, "reports").build_report(c.db, iid)
        except reports_module.IncidentNotFound:
            raise HTTPException(status_code=404, detail=f"incident {iid} not found") from None

    def acknowledgement(iid: int) -> Optional[dict[str, Any]]:
        entries = c.audit.query(incident_id=iid, type=ESCALATION_ACK, limit=1)
        if not entries:
            return None
        e = entries[0]
        return {"operator": e.get("operator"), "ts": e.get("ts")}

    api = _Router(app, API_PREFIX)

    # ===================================================================== health / overview
    @api.get("/health")
    async def health(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        try:
            await asyncio.to_thread(c.db.query_one, "SELECT 1 AS ok")
            database = {"status": "ok"}
        except Exception:  # noqa: BLE001
            database = {"status": "error"}

        docker_client = c.docker_client or getattr(c.collector, "docker", None)
        ping = getattr(docker_client, "ping", None)
        if ping is None:
            docker_state = {"status": "unknown"}
        else:
            try:
                await asyncio.to_thread(ping)
                docker_state = {"status": "ok"}
            except Exception:  # noqa: BLE001
                docker_state = {"status": "error"}

        llm_state: dict[str, Any] = {"status": "unavailable", "mode": "rule_based"}
        if c.llm is not None:
            st = c.llm.status()
            llm_state = {
                "status": "ok" if st.get("available") else "unavailable",
                "mode": "rule_based" if not st.get("available") else "llm",
                "llm_enabled": st.get("llm_enabled"),
            }
        overall = "ok" if database["status"] == "ok" and docker_state["status"] != "error" else "degraded"
        return {"status": overall, "database": database, "docker": docker_state, "llm": llm_state,
                "ts": c.clock()}

    @api.get("/services")
    def services(_: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        graph = _need(c, "graph")
        open_by_service: dict[str, int] = {}
        for r in c.db.query(
                "SELECT a.service AS service, COUNT(DISTINCT a.incident_id) AS n FROM alerts a "
                "JOIN incidents i ON i.id=a.incident_id WHERE i.state NOT IN ('resolved','escalated') "
                "GROUP BY a.service"):
            open_by_service[r["service"]] = r["n"]
        reliability: dict[str, Any] = {}
        engine = getattr(c, "slo", None)
        if engine is not None:
            try:
                reliability = engine.reliability(engine.evaluate(c.clock(), raise_alerts=False))
            except Exception:  # noqa: BLE001 - the budget indicator must not break the service list
                reliability = {}
        out = []
        for name in graph.nodes:
            node = graph.node(name)
            latest = c.db.query(
                "SELECT m.metric AS metric, m.value AS value, m.ts AS ts FROM metric_samples m "
                "JOIN (SELECT metric, MAX(ts) AS mts FROM metric_samples WHERE service=? GROUP BY metric) x "
                "ON m.metric=x.metric AND m.ts=x.mts WHERE m.service=? ORDER BY m.metric, m.id",
                (name, name))
            last_ts = max((r["ts"] for r in latest), default=None)
            # collection_failure is only written when a collection step fails, so its latest
            # row stays forever; report it only if it belongs to the newest collection cycle.
            metrics = {r["metric"]: r["value"] for r in latest
                       if r["metric"] != "collection_failure" or r["ts"] == last_ts}
            entry = {
                "name": name, "status": graph.health(name), "criticality": node.criticality,
                "scalable": node.scalable, "open_incidents": open_by_service.get(name, 0),
                "metrics": metrics,
                "last_ts": last_ts,
            }
            if name in reliability:
                # Error budget is a separate reliability indicator, it never changes `status`.
                entry["error_budget"] = reliability[name]
            out.append(entry)
        return out

    @api.get("/metrics")
    def metrics(service: Optional[str] = Query(None, max_length=128),
                metric: Optional[str] = Query(None, max_length=128),
                window: Optional[str] = Query(None, max_length=16),
                _: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        seconds = parse_window(window)
        now = c.clock()
        rows = c.db.query_metric_samples(service=service, metric=metric, since=now - seconds,
                                         until=now, limit=MAX_ROWS)
        return {"service": service, "metric": metric, "window_seconds": seconds,
                "samples": [{"ts": r["ts"], "service": r["service"], "metric": r["metric"],
                             "value": r["value"]} for r in rows]}

    @api.get("/graph")
    def graph_view(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        return _need(c, "graph").to_dict()

    # ===================================================================== incidents
    @api.get("/incidents")
    def incidents(state: Optional[str] = Query(None, max_length=32),
                  limit: int = Query(100, ge=1, le=500),
                  _: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        rows = c.db.query("SELECT * FROM incidents ORDER BY id")
        if state:
            rows = [r for r in rows if r["state"] == state]
        active = rank_order(r for r in rows if r["state"] not in TERMINAL_STATES)
        finished = sorted((r for r in rows if r["state"] in TERMINAL_STATES),
                          key=lambda r: (-r["created_ts"], -r["id"]))
        out = []
        for r in active + finished:
            r = dict(r)
            services = sorted({a["service"] for a in alert_rows(r["id"])})
            r["services"] = services
            if r["state"] in TERMINAL_STATES:
                r["rank"] = None
            out.append(r)
        return out[:limit]

    @api.get("/incidents/{incident_id}")
    def incident_detail(incident_id: int, _: Optional[Operator] = Depends(optional_operator)
                        ) -> dict[str, Any]:
        row = incident_row(incident_id)
        report = build_report(incident_id)
        alerts = alert_rows(incident_id)
        report_row = c.db.query_one(
            "SELECT source, model, created_ts FROM reports WHERE incident_id=? ORDER BY id DESC LIMIT 1",
            (incident_id,))
        approvals = []
        if c.approvals is not None:
            for r in c.db.query("SELECT id FROM approvals WHERE incident_id=? ORDER BY id", (incident_id,)):
                a = c.approvals.get(r["id"])
                if a is not None:
                    approvals.append(_approval_dict(a))
        return {
            "incident": {**row, "services": sorted({a["service"] for a in alerts})},
            "alerts": alerts,
            "report": report.root_cause.model_dump(mode="json") if report.root_cause else None,
            "report_source": report_row,
            "summary": report.summary,
            "status": report.status,
            "actions": [a.model_dump(mode="json") for a in report.actions],
            "approvals": approvals,
            "verification": report.verification.model_dump(mode="json") if report.verification else None,
            "time_to_detect": report.time_to_detect,
            "time_to_recovery": report.time_to_recovery,
            "acknowledged": acknowledgement(incident_id),
        }

    @api.get("/incidents/{incident_id}/similar")
    def incident_similar(incident_id: int, _: Optional[Operator] = Depends(optional_operator)
                         ) -> list[dict[str, Any]]:
        row = incident_row(incident_id)
        kb = _need(c, "knowledge")
        alerts = alert_rows(incident_id)
        service = row.get("root_candidate") or (alerts[0]["service"] if alerts else None)
        query: dict[str, Any] = {
            "incident_id": incident_id, "service": service,
            "signature": sorted({f"{a['service']}:{a['metric']}" for a in alerts})}
        try:
            report = reports_module.build_report(c.db, incident_id)
            if report.root_cause is not None:
                query["category"] = report.root_cause.category.value
        except Exception:  # noqa: BLE001
            pass
        return kb.find_similar(query, 3)

    @api.get("/incidents/{incident_id}/timeline")
    def incident_timeline(incident_id: int, _: Optional[Operator] = Depends(optional_operator)
                          ) -> list[dict[str, Any]]:
        incident_row(incident_id)
        return [t.model_dump(mode="json") for t in _need(c, "reports").build_timeline(c.db, incident_id)]

    @api.get("/evidence/{evidence_id}")
    def evidence(evidence_id: str, _: Optional[Operator] = Depends(optional_operator)
                 ) -> dict[str, Any]:
        """Resolve an evidence id (m:<id> metric sample, l:<id> log line, e:<id> event) to its row."""
        kind, sep, num = evidence_id.partition(":")
        table = {"m": "metric_samples", "l": "log_lines", "e": "events"}.get(kind)
        if not sep or table is None or not num.isdigit() or len(num) > 15:
            raise HTTPException(status_code=422, detail="evidence id must look like m:12, l:5 or e:3")
        row = c.db.query_one(f"SELECT * FROM {table} WHERE id=?", (int(num),))  # table is from a fixed map
        if row is None:
            raise HTTPException(status_code=404, detail=f"evidence {evidence_id} not found")
        return {"id": evidence_id, "kind": {"m": "metric", "l": "log", "e": "event"}[kind], **row}

    @api.get("/incidents/{incident_id}/report")
    def incident_report(incident_id: int,
                        format: str = Query("json", pattern="^(md|json)$"),
                        _: Optional[Operator] = Depends(optional_operator)) -> Response:
        report = build_report(incident_id)
        if format == "md":
            return PlainTextResponse(reports_module.render_markdown(report),
                                     media_type="text/markdown; charset=utf-8")
        return Response(reports_module.to_json(report), media_type="application/json")

    def proof_document(incident_id: int) -> dict[str, Any]:
        incident_row(incident_id)
        pm = getattr(c, "postmortem", None)
        try:
            return proof_module.build_proof(
                c.db, c.audit, incident_id,
                manual_baseline_seconds=float(c.settings.manual_baseline_seconds),
                runbooks=pm.list_runbooks if pm is not None else None, now=c.clock())
        except reports_module.IncidentNotFound:
            raise HTTPException(status_code=404, detail=f"incident {incident_id} not found") from None

    @api.get("/incidents/{incident_id}/proof")
    def incident_proof(incident_id: int, format: str = Query("json", pattern="^(md|json)$"),
                       _: Optional[Operator] = Depends(optional_operator)) -> Response:
        """The whole story of one incident: evidence, decision, safeguards, action, metrics, result."""
        doc = proof_document(incident_id)
        if format == "md":
            return PlainTextResponse(proof_module.render_proof_markdown(doc),
                                     media_type="text/markdown; charset=utf-8")
        return JSONResponse(doc)

    @api.get("/incidents/{incident_id}/review")
    async def incident_review(incident_id: int, _: Optional[Operator] = Depends(optional_operator)
                              ) -> dict[str, Any]:
        row = incident_row(incident_id)
        pm = _need(c, "postmortem")
        review = await asyncio.to_thread(pm.get_review, incident_id)
        if review is None:
            if row["state"] not in TERMINAL_STATES:
                raise HTTPException(status_code=404, detail="no review yet: incident is still in progress")
            review = await pm.generate_review(incident_id)
        return review.model_dump(mode="json")

    @api.post("/incidents/{incident_id}/ack")
    def incident_ack(incident_id: int, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        row = incident_row(incident_id)
        if row["state"] != "escalated":
            raise HTTPException(status_code=409, detail="only escalated incidents can be acknowledged")
        existing = acknowledgement(incident_id)
        if existing is None:
            c.audit.append(ESCALATION_ACK, incident_id=incident_id, operator=operator.sub,
                           payload={"incident_id": incident_id})
            existing = acknowledgement(incident_id)
        return {"incident_id": incident_id, "acknowledged": existing}

    # ===================================================================== approvals
    def decide(approval_id: int, fn: Callable[[], Any]) -> dict[str, Any]:
        try:
            approval = fn()
        except ApprovalNotFound:
            raise HTTPException(status_code=404, detail=f"approval {approval_id} not found") from None
        except ApprovalStateError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None
        return _approval_dict(approval)

    @api.get("/approvals")
    def approvals_pending(_: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        return [_approval_dict(a) for a in _need(c, "approvals").list_pending()]

    @api.post("/approvals/{approval_id}/approve")
    def approval_approve(approval_id: int, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        svc = _need(c, "approvals")
        return decide(approval_id, lambda: svc.approve(approval_id, operator.sub))

    @api.post("/approvals/{approval_id}/reject")
    def approval_reject(approval_id: int, body: Optional[RejectBody] = None,
                        operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        svc = _need(c, "approvals")
        reason = (body.reason if body else None) or "rejected by operator"
        return decide(approval_id, lambda: svc.reject(approval_id, operator.sub, reason))

    @api.get("/approvals/{approval_id}/impact")
    def approval_impact(approval_id: int, _: Optional[Operator] = Depends(optional_operator)
                        ) -> dict[str, Any]:
        approval = _need(c, "approvals").get(approval_id)
        if approval is None:
            raise HTTPException(status_code=404, detail=f"approval {approval_id} not found")
        preview = approval.impact_preview
        if preview is None:
            action = c.db.get("actions", approval.action_id)
            if action is not None and c.graph is not None:
                try:
                    preview = impact_preview(action["type"], action["target"], c.graph)
                except KeyError:
                    preview = None
        if preview is None:
            raise HTTPException(status_code=404, detail="no impact preview available")
        return {"approval_id": approval_id, "action_id": approval.action_id, "impact": preview}

    # ===================================================================== audit / knowledge
    @api.get("/audit")
    def audit_list(incident: Optional[int] = Query(None, ge=0),
                   type: Optional[str] = Query(None, max_length=64),
                   limit: int = Query(200, ge=1, le=1000), offset: int = Query(0, ge=0),
                   _: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        return c.audit.query(incident_id=incident, type=type, limit=limit, offset=offset,
                             newest_first=True)

    @api.get("/knowledge")
    def knowledge_list(service: Optional[str] = Query(None, max_length=128),
                       category: Optional[str] = Query(None, max_length=64),
                       _: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        return _need(c, "knowledge").list(service=service, category=category)

    # ===================================================================== config
    def config_view() -> dict[str, Any]:
        llm = c.llm.status() if c.llm is not None else None
        dry_run = c.safeguards.dry_run if c.safeguards is not None else c.settings.dry_run
        return {
            "settings": _masked_config(c.settings),
            "dry_run": dry_run,
            "dry_run_toggle_enabled": c.settings.dry_run_toggle_enabled,
            "llm": None if llm is None else {
                "available": llm.get("available"), "llm_enabled": llm.get("llm_enabled"),
                "rule_based_mode": llm.get("rule_based_mode"), "model": llm.get("model")},
            "rule_based_mode": c.settings.rule_based_mode,
            "public_read_only": c.settings.public_read_only,
        }

    @api.get("/config")
    def config_get(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        return config_view()

    @api.put("/config/dry-run")
    def config_dry_run(body: DryRunBody, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        try:
            _need(c, "safeguards").set_dry_run(body.enabled, operator=operator.sub)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from None
        return config_view()

    @api.put("/config/llm-enabled")
    def config_llm_enabled(body: LlmEnabledBody, operator: Operator = Depends(get_operator)
                           ) -> dict[str, Any]:
        llm = _need(c, "llm")
        previous = bool(llm.llm_enabled)
        llm.set_enabled(body.enabled)
        c.audit.append(audit_events.CONFIG_CHANGE, operator=operator.sub,
                       payload={"setting": "llm_enabled", "old": previous, "new": bool(body.enabled)})
        return config_view()

    # ===================================================================== faults
    @api.post("/faults")
    async def faults_inject(body: FaultBody, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        injector = _need(c, "faults")
        if body.source == "ai":
            # A guided demo resets and measures the environment itself; do not inject underneath it.
            runner = c.demo_runner
            status = getattr(runner, "status", None)
            data = await _maybe_await(status()) if callable(status) else {}
            if isinstance(data, dict) and data.get("running"):
                raise HTTPException(status_code=409, detail="a demo scenario is already running")
        try:
            return await injector.inject(body.scenario, body.target, body.params, operator=operator.sub,
                                         source=body.source, note=body.note)
        except FaultRefused as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from None
        except FaultError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    @api.post("/faults/reset")
    async def faults_reset(operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        return await _need(c, "faults").reset(operator=operator.sub)

    # ===================================================================== analytics
    @api.get("/predictions")
    def predictions(_: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        return _need(c, "predictor").list_predictions()

    @api.get("/logs/patterns")
    def log_patterns(service: Optional[str] = Query(None, max_length=128),
                     window: Optional[str] = Query(None, max_length=16),
                     by: str = Query("count", pattern="^(count|growth)$"),
                     limit: int = Query(10, ge=1, le=100),
                     _: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        seconds = parse_window(window)
        now = c.clock()
        return _need(c, "log_analyzer").top_templates(service, now - seconds, now, by=by, limit=limit)

    @api.get("/cost/recommendations")
    def cost_recommendations(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        optimizer = _need(c, "cost")
        now = c.clock()
        return {"recommendations": optimizer.recommendations(now),
                "utilization": optimizer.utilization_all(now)}

    @api.get("/slo")
    def slo_view(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        engine = _need(c, "slo")
        return {"slos": engine.evaluate(c.clock(), raise_alerts=False), "trend": engine.trend()}

    @api.get("/resilience")
    def resilience(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        return _need(c, "slo").resilience(c.clock())

    @api.get("/summary")
    def summary(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        return _need(c, "reports").summary(c.db).model_dump(mode="json")

    @api.get("/value")
    def value_view(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        return _need(c, "value").summary(c.clock())

    @api.get("/runbooks")
    def runbooks(_: Optional[Operator] = Depends(optional_operator)) -> list[dict[str, Any]]:
        return [r.model_dump(mode="json") for r in _need(c, "postmortem").list_runbooks()]

    @api.get("/agents/{incident_id}/activity")
    def agents_activity(incident_id: int, _: Optional[Operator] = Depends(optional_operator)
                        ) -> list[dict[str, Any]]:
        incident_row(incident_id)
        return agent_activity(c.audit, incident_id)

    @api.post("/copilot/ask")
    async def copilot_ask(body: CopilotBody, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        answer = await _need(c, "copilot").ask(body.question, operator=operator.sub)
        return answer.model_dump(mode="json")

    @api.get("/metrics/prometheus")
    def prometheus(_: Optional[Operator] = Depends(optional_operator)) -> Response:
        llm_status = c.llm.status() if c.llm is not None else None
        return Response(render_metrics(c.db, llm_status),
                        media_type="text/plain; version=0.0.4; charset=utf-8")

    # ===================================================================== demo
    @api.post("/demo/run")
    async def demo_run(body: DemoBody, operator: Operator = Depends(get_operator)) -> dict[str, Any]:
        runner = _need(c, "demo_runner")
        started = c.clock()
        try:
            result = await _maybe_await(runner.run(body.scenario))
        except (ValueError, KeyError) as exc:
            raise HTTPException(status_code=422, detail=str(exc) or "invalid scenario") from None
        c.audit.append(audit_events.CONFIG_CHANGE, operator=operator.sub,
                       payload={"setting": "demo_run", "scenario": body.scenario})
        return {"scenario": body.scenario, "started_ts": started,
                "stages": result if isinstance(result, (dict, list)) else None}

    @api.get("/demo/status")
    async def demo_status(_: Optional[Operator] = Depends(optional_operator)) -> dict[str, Any]:
        runner = c.demo_runner
        if runner is None:
            return {"available": False}
        status = getattr(runner, "status", None)
        data = await _maybe_await(status()) if callable(status) else {}
        return {"available": True, **(data if isinstance(data, dict) else {"status": data})}

    # ===================================================================== websocket
    @app.websocket(f"{API_PREFIX}/ws")
    async def websocket_endpoint(ws: WebSocket) -> None:
        token = websocket_token(ws.query_params)
        if not (c.settings.public_read_only and token is None):
            try:
                auth.authenticate_token(token)
            except HTTPException:
                await ws.close(code=WS_POLICY_VIOLATION)
                return
        conn = broadcaster.register()
        await ws.accept()

        async def sender() -> None:
            while True:
                event = await conn.queue.get()
                if event is _CLOSE:
                    return
                await ws.send_json(event)

        async def receiver() -> None:
            while True:  # client messages are ignored; this detects the disconnect
                await ws.receive_text()

        tasks = [asyncio.ensure_future(sender()), asyncio.ensure_future(receiver())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            broadcaster.unregister(conn)
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            try:
                await ws.close()
            except Exception:  # noqa: BLE001 - already closed
                pass

    return app


class _Router:
    """Tiny helper that registers routes under a common prefix."""

    def __init__(self, app: FastAPI, prefix: str) -> None:
        self.app = app
        self.prefix = prefix

    def get(self, path: str, **kw: Any):
        return self.app.get(self.prefix + path, **kw)

    def post(self, path: str, **kw: Any):
        return self.app.post(self.prefix + path, **kw)

    def put(self, path: str, **kw: Any):
        return self.app.put(self.prefix + path, **kw)
