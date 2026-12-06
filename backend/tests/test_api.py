"""REST routes and WebSocket (Requirements 3.8, 7.9, 7.12, 10.5, 12.14, 15.6, 16.5, 18.7, 19.2)."""
import asyncio
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sentinel import audit as A
from sentinel import reports as R
from sentinel.api import AppContainer, Broadcaster, create_app, parse_window
from sentinel.audit import AuditLog
from sentinel.approvals import ApprovalService
from sentinel.auth import AuthError, Operator, make_dependencies
from sentinel.config import Settings
from sentinel.copilot import Copilot
from sentinel.cost import CostOptimizer
from sentinel.db import Database
from sentinel.faults import FaultInjector
from sentinel.graph import DependencyGraph
from sentinel.knowledge import KnowledgeBase
from sentinel.llm import LLMClient
from sentinel.log_analyzer import LogAnalyzer
from sentinel.models import MetricSample
from sentinel.postmortem import PostmortemService
from sentinel.predictor import Predictor
from sentinel.report import RootCauseReport
from sentinel.safeguards import Safeguards
from sentinel.slo import SloEngine
from sentinel.value import ValueCalculator

from .fakes import FakeDockerClient, FakeHttpClient

SERVICES_YAML = Path(__file__).resolve().parents[2] / "config" / "services.yaml"
SECRET = "sk-super-secret-key"
WEBHOOK = "https://hooks.example.com/T000/B000/XXXX"
ALICE = {"Authorization": "Bearer alice-token"}
BOB = {"Authorization": "Bearer bob-token"}
RC = RootCauseReport(root_cause="cpu hog on orders-api", category="cpu_saturation",
                     affected_service="orders-api", confidence=0.8, evidence=["m:1"],
                     recommended_action_type="restart")


class FakeVerifier:
    """Stands in for ClerkVerifier: tokens map to operators, anything else is rejected."""

    TOKENS = {"alice-token": Operator("user_alice", "alice@example.com"),
              "bob-token": Operator("user_bob", "bob@example.com")}

    def verify(self, token):
        if token in self.TOKENS:
            return self.TOKENS[token]
        raise AuthError(401, "Invalid token")


class FakePipeline:
    def __init__(self):
        self.subscribers = []

    def subscribe(self, cb):
        self.subscribers.append(cb)

    def unsubscribe(self, cb):
        self.subscribers.remove(cb)

    def emit(self, kind, data):
        for cb in list(self.subscribers):
            cb({"type": kind, "ts": time.time(), "data": data})


class FakeCollector:
    def __init__(self):
        self.subscribers = []
        self.docker = FakeDockerClient()

    def subscribe(self, cb):
        self.subscribers.append(cb)


class FakeDemo:
    def __init__(self):
        self.runs = []

    async def run(self, scenario):
        if scenario == "nope":
            raise ValueError("unknown scenario")
        self.runs.append(scenario)
        return {"detect": 1.0, "diagnose": 2.0}

    def status(self):
        return {"running": False, "last": self.runs[-1] if self.runs else None}


class Env:
    pass


def wait_until(cond, timeout=3.0):
    """Let the server side of a TestClient WebSocket finish before the client context exits."""
    deadline = time.time() + timeout
    while time.time() < deadline and not cond():
        time.sleep(0.02)
    time.sleep(0.1)
    assert cond()


def build(settings=None, **overrides):
    e = Env()
    e.settings = settings or Settings(nexus_api_key=SECRET, nexus_api_url="https://llm.example.com/v1",
                                      webhook_url=WEBHOOK, allowed_operators=["alice@example.com", "user_bob"])
    e.db = Database(":memory:")
    e.audit = AuditLog(e.db)
    e.graph = DependencyGraph.from_yaml(SERVICES_YAML)
    e.kb = KnowledgeBase(e.db)
    e.llm = LLMClient(e.settings, e.audit)
    e.llm.set_enabled(False)  # never call the network from tests
    e.approvals = ApprovalService(e.db, e.audit, e.settings)
    e.safeguards = Safeguards(e.db, e.audit, e.settings)
    e.docker = FakeDockerClient.demo()
    e.docker.ping = lambda: True
    e.http = FakeHttpClient()
    e.faults = FaultInjector(e.docker, e.http, e.db, e.audit)
    e.pipeline = FakePipeline()
    e.collector = FakeCollector()
    e.demo = FakeDemo()
    e.postmortem = PostmortemService(e.llm, e.db, e.audit)
    e.container = AppContainer(
        settings=e.settings, db=e.db, audit=e.audit,
        auth=make_dependencies(e.settings, FakeVerifier()),
        graph=e.graph, collector=e.collector, predictor=Predictor(e.db, e.settings),
        log_analyzer=LogAnalyzer(e.db, e.settings), safeguards=e.safeguards,
        approvals=e.approvals, knowledge=e.kb, pipeline=e.pipeline, llm=e.llm, faults=e.faults,
        cost=CostOptimizer(e.db, e.settings, {"orders-api": {"cpu": 100.0, "memory": 512.0}}),
        slo=SloEngine(e.db, e.settings), value=ValueCalculator(e.db, e.settings),
        postmortem=e.postmortem, copilot=Copilot(e.llm, e.db, e.audit, e.kb, graph=e.graph),
        demo_runner=e.demo, docker_client=e.docker)
    for k, v in overrides.items():
        setattr(e.container, k, v)
    e.app = create_app(e.container)
    e.client = TestClient(e.app)
    return e


@pytest.fixture()
def env():
    e = build()
    yield e
    e.db.close()


def add_incident(db, state="resolved", created=None, severity=50, services=("orders-api",), report=True):
    created = created if created is not None else time.time() - 300
    resolved = created + 60 if state == "resolved" else None
    iid = db.insert("incidents", {"state": state, "severity": severity, "root_candidate": services[0],
                                  "created_ts": created, "resolved_ts": resolved,
                                  "ttr_seconds": 60.0 if resolved else None})
    for s in services:
        db.insert("alerts", {"incident_id": iid, "service": s, "metric": "cpu_percent",
                             "observed": 95.0, "baseline": 20.0, "method": "zscore",
                             "state": "active", "first_ts": created, "last_ts": created + 5})
    if report:
        db.insert("reports", {"incident_id": iid, "source": "rule_based", "model": None,
                              "json": RC.model_dump_json(), "created_ts": created + 10})
    return iid


def add_pending_approval(e, iid):
    aid = e.db.insert("actions", {"incident_id": iid, "type": "rollback", "target": "orders-api",
                                  "reason": "bad deploy", "status": "planned", "attempt": 1,
                                  "created_ts": time.time()})
    from sentinel.models import RecoveryAction
    action = RecoveryAction(id=aid, incident_id=iid, type="rollback", target="orders-api")
    return e.approvals.create(action, iid, {"text": "rollback preview"})


# ----------------------------------------------------------------- health, config, errors
def test_health_reports_status_without_secrets(env):
    r = env.client.get("/api/health", headers=ALICE)
    assert r.status_code == 200
    body = r.json()
    assert body["database"]["status"] == "ok" and body["docker"]["status"] == "ok"
    assert body["llm"]["status"] in ("ok", "unavailable")
    assert SECRET not in r.text and WEBHOOK not in r.text


MODEL_ID = "vendor/secret-model-1b"


def test_health_never_exposes_model_name(env):
    env.llm.model = MODEL_ID
    for headers in (ALICE, None):
        e = env if headers else build(Settings(public_read_only=True))
        if headers is None:
            e.llm.model = MODEL_ID
        r = e.client.get("/api/health", headers=headers)
        assert r.status_code == 200
        assert MODEL_ID not in r.text and "model" not in r.json()["llm"]
        assert set(r.json()["llm"]) >= {"status", "mode"}


def test_model_id_hidden_from_anonymous_reads_but_kept_for_operators():
    e = build(Settings(public_read_only=True, nexus_model=MODEL_ID))
    e.llm.model = MODEL_ID
    iid = add_incident(e.db)
    e.db.insert("reports", {"incident_id": iid, "source": "llm", "model": MODEL_ID,
                            "json": RC.model_dump_json(), "created_ts": time.time()})
    e.audit.append(A.CONFIG_CHANGE, incident_id=iid, payload={"model": MODEL_ID, "note": f"using {MODEL_ID}"})
    paths = [f"/api/incidents/{iid}", f"/api/incidents/{iid}/proof", f"/api/incidents/{iid}/proof?format=md",
             "/api/audit", "/api/config", "/api/health"]
    for p in paths:
        anon = e.client.get(p)
        assert anon.status_code == 200, p
        assert MODEL_ID not in anon.text, p
    assert e.client.get(f"/api/incidents/{iid}").json()["report_source"]["source"] == "llm"
    # an authenticated operator still gets the id for traceability
    assert e.client.get("/api/config", headers=ALICE).json()["llm"]["model"] == MODEL_ID
    assert e.client.get(f"/api/incidents/{iid}", headers=ALICE).json()["report_source"]["model"] == MODEL_ID
    assert MODEL_ID in e.client.get("/api/audit", headers=ALICE).text
    # the proof document and the stored row keep it too
    assert e.db.query_one("SELECT model FROM reports WHERE source='llm'")["model"] == MODEL_ID
    e.db.close()


def test_health_is_degraded_when_docker_is_down(env):
    def down():
        raise ConnectionError("no docker")
    env.docker.ping = down
    body = env.client.get("/api/health", headers=ALICE).json()
    assert body["docker"]["status"] == "error" and body["status"] == "degraded"


def test_config_is_masked_and_hides_operator_list(env):
    r = env.client.get("/api/config", headers=ALICE)
    assert r.status_code == 200
    assert SECRET not in r.text and WEBHOOK not in r.text and "alice@example.com" not in r.text
    cfg = r.json()
    assert cfg["settings"]["nexus_api_key"] == "****" and cfg["settings"]["webhook_url"] == "****"
    assert cfg["dry_run"] is False and "llm" in cfg


def test_dry_run_toggle_is_audited_with_operator(env):
    r = env.client.put("/api/config/dry-run", json={"enabled": True}, headers=ALICE)
    assert r.status_code == 200 and r.json()["dry_run"] is True
    entry = env.audit.query(type=A.CONFIG_CHANGE)[-1]
    assert entry["operator"] == "user_alice"
    assert entry["payload"] == {"setting": "dry_run", "old": False, "new": True}


def test_dry_run_toggle_disabled_by_config_is_403():
    e = build(Settings(dry_run_toggle_enabled=False))
    r = e.client.put("/api/config/dry-run", json={"enabled": True}, headers=ALICE)
    assert r.status_code == 403 and r.json()["error"]["status"] == 403


def test_llm_toggle_switches_and_audits(env):
    r = env.client.put("/api/config/llm-enabled", json={"enabled": False}, headers=BOB)
    assert r.status_code == 200
    assert env.llm.llm_enabled is False and r.json()["llm"]["llm_enabled"] is False
    entry = env.audit.query(type=A.CONFIG_CHANGE)[-1]
    assert entry["operator"] == "user_bob" and entry["payload"]["setting"] == "llm_enabled"


def test_validation_error_has_consistent_shape(env):
    r = env.client.put("/api/config/dry-run", json={"enabled": "maybe"}, headers=ALICE)
    assert r.status_code == 422
    body = r.json()
    assert body["error"]["status"] == 422 and body["detail"] == body["error"]["message"]
    r = env.client.put("/api/config/dry-run", json={"enabled": True, "extra": 1}, headers=ALICE)
    assert r.status_code == 422


def test_cors_allows_dashboard_origin(env):
    r = env.client.options("/api/health", headers={"Origin": "http://localhost:5173",
                                                   "Access-Control-Request-Method": "GET"})
    assert r.headers.get("access-control-allow-origin") == "http://localhost:5173"
    r = env.client.options("/api/health", headers={"Origin": "http://evil.example",
                                                   "Access-Control-Request-Method": "GET"})
    assert "access-control-allow-origin" not in r.headers


# ----------------------------------------------------------------- authentication
MUTATIONS = [
    ("post", "/api/incidents/1/ack", None),
    ("post", "/api/approvals/1/approve", None),
    ("post", "/api/approvals/1/reject", {}),
    ("put", "/api/config/dry-run", {"enabled": True}),
    ("put", "/api/config/llm-enabled", {"enabled": True}),
    ("post", "/api/faults", {"scenario": "cpu_hog"}),
    ("post", "/api/faults/reset", None),
    ("post", "/api/copilot/ask", {"question": "hi"}),
    ("post", "/api/demo/run", {"scenario": "cpu_hog"}),
]


@pytest.mark.parametrize("method,path,body", MUTATIONS)
def test_mutations_require_a_valid_token(env, method, path, body):
    call = getattr(env.client, method)
    kw = {"json": body} if body is not None else {}
    assert call(path, **kw).status_code == 401
    assert call(path, headers={"Authorization": "Bearer forged"}, **kw).status_code == 401
    assert call(path, headers={"Authorization": "Basic abc"}, **kw).status_code == 401


def test_reads_require_token_unless_public_read_only(env):
    assert env.client.get("/api/services").status_code == 401
    assert env.client.get("/api/services", headers=ALICE).status_code == 200
    e = build(Settings(public_read_only=True))
    assert e.client.get("/api/services").status_code == 200
    assert e.client.put("/api/config/dry-run", json={"enabled": True}).status_code == 401


def test_operator_not_in_allowlist_gets_403():
    e = build(Settings(allowed_operators=["alice@example.com"]))
    assert e.client.get("/api/services", headers=BOB).status_code == 403
    assert e.client.put("/api/config/dry-run", json={"enabled": True}, headers=BOB).status_code == 403


def test_unauthenticated_response_carries_challenge_header(env):
    r = env.client.get("/api/services")
    assert r.headers["www-authenticate"] == "Bearer"


# ----------------------------------------------------------------- approvals
def test_approval_flow_via_api_records_operator(env):
    iid = add_incident(env.db, "investigating", report=False)
    a = add_pending_approval(env, iid)
    pending = env.client.get("/api/approvals", headers=ALICE).json()
    assert [p["id"] for p in pending] == [a.id]
    impact = env.client.get(f"/api/approvals/{a.id}/impact", headers=ALICE).json()
    assert impact["impact"] == {"text": "rollback preview"}

    r = env.client.post(f"/api/approvals/{a.id}/approve", headers=ALICE)
    assert r.status_code == 200
    assert r.json()["status"] == "approved" and r.json()["operator"] == "user_alice"
    entry = env.audit.query(type=A.APPROVAL)[-1]
    assert entry["operator"] == "user_alice" and entry["incident_id"] == iid

    again = env.client.post(f"/api/approvals/{a.id}/approve", headers=BOB)
    assert again.status_code == 409
    assert env.client.post(f"/api/approvals/{a.id}/reject", headers=BOB).status_code == 409
    assert env.approvals.get(a.id).operator == "user_alice"


def test_reject_records_reason_and_unknown_approval_is_404(env):
    iid = add_incident(env.db, "investigating", report=False)
    a = add_pending_approval(env, iid)
    r = env.client.post(f"/api/approvals/{a.id}/reject", json={"reason": "too risky"}, headers=BOB)
    assert r.status_code == 200
    assert (r.json()["status"], r.json()["operator"], r.json()["reason"]) == ("rejected", "user_bob", "too risky")
    assert env.audit.query(type=A.REJECTION)[-1]["operator"] == "user_bob"
    assert env.client.post("/api/approvals/9999/approve", headers=ALICE).status_code == 404
    assert env.client.get("/api/approvals/9999/impact", headers=ALICE).status_code == 404


def test_expired_approval_cannot_be_approved(env):
    iid = add_incident(env.db, "investigating", report=False)
    a = add_pending_approval(env, iid)
    env.db.update("approvals", a.id, {"expires_ts": time.time() - 5})
    assert env.client.post(f"/api/approvals/{a.id}/approve", headers=ALICE).status_code == 409
    assert env.approvals.get(a.id).status == "pending"


# ----------------------------------------------------------------- incidents
def test_incident_detail_has_alerts_report_actions_approvals_verification(env):
    iid = add_incident(env.db, "resolved")
    a = add_pending_approval(env, iid)
    env.approvals.approve(a.id, "user_alice")
    env.db.append_audit(A.VERIFICATION, {"passed": True}, iid)
    r = env.client.get(f"/api/incidents/{iid}", headers=ALICE)
    assert r.status_code == 200
    d = r.json()
    assert d["incident"]["id"] == iid and d["incident"]["services"] == ["orders-api"]
    assert len(d["alerts"]) == 1 and d["alerts"][0]["metric"] == "cpu_percent"
    assert d["report"]["category"] == "cpu_saturation" and d["report_source"]["source"] == "rule_based"
    assert d["actions"][0]["type"] == "rollback" and d["actions"][0]["approval_operator"] == "user_alice"
    assert d["approvals"][0]["status"] == "approved"
    assert d["verification"]["passed"] is True
    assert env.client.get("/api/incidents/9999", headers=ALICE).status_code == 404


def test_incident_list_is_ranked_by_severity_then_finished_last(env):
    now = time.time()
    low = add_incident(env.db, "investigating", created=now - 50, severity=20, report=False)
    high = add_incident(env.db, "investigating", created=now - 40, severity=80, report=False)
    done = add_incident(env.db, "resolved", created=now - 500, severity=99, report=False)
    rows = env.client.get("/api/incidents", headers=ALICE).json()
    assert [r["id"] for r in rows] == [high, low, done]
    assert [r["rank"] for r in rows] == [1, 2, None]
    only = env.client.get("/api/incidents?state=resolved", headers=ALICE).json()
    assert [r["id"] for r in only] == [done]
    assert env.client.get("/api/incidents?limit=0", headers=ALICE).status_code == 422


def test_report_markdown_and_json_and_round_trip(env):
    iid = add_incident(env.db, "resolved")
    md = env.client.get(f"/api/incidents/{iid}/report?format=md", headers=ALICE)
    assert md.status_code == 200 and md.headers["content-type"].startswith("text/markdown")
    assert f"# Incident {iid} report" in md.text
    js = env.client.get(f"/api/incidents/{iid}/report?format=json", headers=ALICE)
    assert js.status_code == 200 and js.headers["content-type"].startswith("application/json")
    assert R.from_json(js.text) == R.build_report(env.db, iid)
    assert env.client.get(f"/api/incidents/{iid}/report", headers=ALICE).json()["incident_id"] == iid
    assert env.client.get(f"/api/incidents/{iid}/report?format=pdf", headers=ALICE).status_code == 422
    assert env.client.get("/api/incidents/9999/report", headers=ALICE).status_code == 404


def test_report_for_open_incident_is_marked_in_progress(env):
    iid = add_incident(env.db, "investigating")
    assert env.client.get(f"/api/incidents/{iid}/report", headers=ALICE).json()["status"] == "in_progress"
    assert "IN PROGRESS" in env.client.get(f"/api/incidents/{iid}/report?format=md", headers=ALICE).text


def test_timeline_similar_review_and_agent_activity(env):
    iid = add_incident(env.db, "resolved")
    env.db.append_audit(A.STATE_CHANGE, {"to": "resolved"}, iid)
    tl = env.client.get(f"/api/incidents/{iid}/timeline", headers=ALICE).json()
    assert tl and [t["ts"] for t in tl] == sorted(t["ts"] for t in tl)

    env.kb.store({"incident_id": 500, "service": "orders-api", "category": "cpu_saturation",
                  "signature": ["orders-api:cpu_percent"], "root_cause": "cpu", "action": "restart",
                  "outcome": "resolved", "ttr_seconds": 30})
    sim = env.client.get(f"/api/incidents/{iid}/similar", headers=ALICE).json()
    assert [s["incident_id"] for s in sim] == [500]

    review = env.client.get(f"/api/incidents/{iid}/review", headers=ALICE)
    assert review.status_code == 200 and review.json()["incident_id"] == iid
    assert env.client.get(f"/api/incidents/{iid}/review", headers=ALICE).json() == review.json()
    open_iid = add_incident(env.db, "investigating")
    assert env.client.get(f"/api/incidents/{open_iid}/review", headers=ALICE).status_code == 404

    env.audit.append(A.AGENT_MESSAGE, incident_id=iid, payload={"sender": "monitor", "message_type": "obs"})
    act = env.client.get(f"/api/agents/{iid}/activity", headers=ALICE).json()
    assert "monitor" in [a["sender"] for a in act]


def test_ack_escalated_incident_records_operator_once(env):
    iid = add_incident(env.db, "escalated", report=False)
    r = env.client.post(f"/api/incidents/{iid}/ack", headers=ALICE)
    assert r.status_code == 200 and r.json()["acknowledged"]["operator"] == "user_alice"
    assert env.client.post(f"/api/incidents/{iid}/ack", headers=BOB).json()["acknowledged"]["operator"] == "user_alice"
    assert env.audit.count(incident_id=iid, type="escalation_ack") == 1
    assert env.client.get(f"/api/incidents/{iid}", headers=ALICE).json()["acknowledged"]["operator"] == "user_alice"
    resolved = add_incident(env.db, "resolved", report=False)
    assert env.client.post(f"/api/incidents/{resolved}/ack", headers=ALICE).status_code == 409
    assert env.client.post("/api/incidents/9999/ack", headers=ALICE).status_code == 404


# ----------------------------------------------------------------- faults, copilot, demo
def test_fault_injection_and_reset_via_api(env):
    r = env.client.post("/api/faults", json={"scenario": "cpu_hog", "params": {"duration": 30}}, headers=ALICE)
    assert r.status_code == 200 and r.json()["target"] == "orders-api"
    assert env.http.posts[-1][0] == "http://orders-api:8000/_fault"
    assert env.audit.query(type=A.FAULT_INJECTED)[-1]["operator"] == "user_alice"
    assert env.client.post("/api/faults", json={"scenario": "meteor"}, headers=ALICE).status_code == 422
    assert env.client.post("/api/faults", json={}, headers=ALICE).status_code == 422
    env.docker.containers.get("postgres").labels["sentinel.managed"] = "false"
    refused = env.client.post("/api/faults", json={"scenario": "database_failure"}, headers=ALICE)
    assert refused.status_code == 403
    assert env.client.post("/api/faults/reset", headers=BOB).status_code == 200
    assert env.audit.query(type=A.FAULT_INJECTED)[-1]["operator"] == "user_bob"


def test_ai_authored_fault_is_audited_with_operator_source_and_short_note(env):
    long_note = "Memory leak in checkout after a release. " + "y" * 300
    r = env.client.post("/api/faults", json={"scenario": "memory_hog", "source": "ai", "note": long_note[:200]},
                        headers=ALICE)
    assert r.status_code == 200 and r.json()["source"] == "ai"
    payload = env.audit.query(type=A.FAULT_INJECTED)[-1]["payload"]
    assert env.audit.query(type=A.FAULT_INJECTED)[-1]["operator"] == "user_alice"
    assert payload["source"] == "ai" and payload["note"] == long_note[:200]
    # the full prompt never travels: a note over 200 characters is refused, unknown sources too
    too_long = env.client.post("/api/faults", json={"scenario": "crash", "source": "ai", "note": "z" * 201}, headers=ALICE)
    assert too_long.status_code == 422
    assert env.client.post("/api/faults", json={"scenario": "crash", "source": "robot"}, headers=ALICE).status_code == 422
    # plain faults are recorded as manual
    env.client.post("/api/faults", json={"scenario": "latency"}, headers=BOB)
    last = env.audit.query(type=A.FAULT_INJECTED)[-1]
    assert last["operator"] == "user_bob" and last["payload"]["source"] == "manual" and "note" not in last["payload"]


def test_ai_authored_fault_needs_auth_and_is_blocked_while_a_demo_runs(env):
    body = {"scenario": "cpu_hog", "source": "ai", "note": "Overloaded orders"}
    assert env.client.post("/api/faults", json=body).status_code == 401
    env.demo.status = lambda: {"running": True}
    busy = env.client.post("/api/faults", json=body, headers=ALICE)
    assert busy.status_code == 409 and env.http.posts == []
    assert env.audit.count(type=A.FAULT_INJECTED) == 0
    # a plain test fault from the control panel is not blocked by this guard
    assert env.client.post("/api/faults", json={"scenario": "cpu_hog"}, headers=ALICE).status_code == 200


def test_ai_authored_fault_cannot_touch_unmanaged_containers(env):
    env.docker.containers.get("postgres").labels["sentinel.managed"] = "false"
    r = env.client.post("/api/faults", json={"scenario": "database_failure", "source": "ai", "note": "DB down"},
                        headers=ALICE)
    assert r.status_code == 403
    assert env.docker.containers.get("postgres").status == "running"
    refused = env.audit.query(type=A.FAULT_REFUSED)[-1]
    assert refused["operator"] == "user_alice" and refused["payload"]["source"] == "ai"


def test_copilot_ask_uses_read_only_copilot(env):
    add_incident(env.db, "investigating")
    before = env.db.query("SELECT * FROM actions")
    r = env.client.post("/api/copilot/ask", json={"question": "which incidents are open?"}, headers=ALICE)
    assert r.status_code == 200 and r.json()["answer"]
    assert env.db.query("SELECT * FROM actions") == before
    assert env.client.post("/api/copilot/ask", json={"question": ""}, headers=ALICE).status_code == 422


def test_demo_run_delegates_to_runner(env):
    r = env.client.post("/api/demo/run", json={"scenario": "cpu_hog"}, headers=ALICE)
    assert r.status_code == 200 and r.json()["stages"] == {"detect": 1.0, "diagnose": 2.0}
    assert env.demo.runs == ["cpu_hog"]
    assert env.client.post("/api/demo/run", json={"scenario": "nope"}, headers=ALICE).status_code == 422
    status = env.client.get("/api/demo/status", headers=ALICE).json()
    assert status == {"available": True, "running": False, "last": "cpu_hog"}


def test_demo_without_runner_is_503_and_status_unavailable():
    e = build(demo_runner=None)
    assert e.client.post("/api/demo/run", json={"scenario": "cpu_hog"}, headers=ALICE).status_code == 503
    assert e.client.get("/api/demo/status", headers=ALICE).json() == {"available": False}


# ----------------------------------------------------------------- read endpoints
def test_services_metrics_graph_audit_knowledge(env):
    now = time.time()
    env.db.insert_metric_samples([(now - 10, "orders-api", "cpu_percent", 41.0),
                                  (now - 5, "orders-api", "cpu_percent", 42.0),
                                  (now - 3, "orders-api", "memory_percent", 30.0),
                                  (now - 7200, "orders-api", "cpu_percent", 5.0)])
    svcs = {s["name"]: s for s in env.client.get("/api/services", headers=ALICE).json()}
    assert set(svcs) == {"gateway", "orders-api", "postgres", "redis"}
    assert svcs["orders-api"]["metrics"]["cpu_percent"] == 42.0
    assert svcs["gateway"]["status"] and svcs["gateway"]["metrics"] == {}

    m = env.client.get("/api/metrics?service=orders-api&metric=cpu_percent&window=15m", headers=ALICE).json()
    assert [s["value"] for s in m["samples"]] == [41.0, 42.0] and m["window_seconds"] == 900
    assert env.client.get("/api/metrics?window=bogus", headers=ALICE).status_code == 422

    g = env.client.get("/api/graph", headers=ALICE).json()
    assert {n["id"] for n in g["nodes"]} == set(svcs) and "health" in g["nodes"][0]
    assert {"source": "gateway", "target": "orders-api", "observed": False} in g["edges"]

    iid = add_incident(env.db, "investigating", report=False)
    env.audit.append(A.STATE_CHANGE, incident_id=iid, payload={"to": "x"})
    env.audit.append(A.VERIFICATION, payload={})
    by_inc = env.client.get(f"/api/audit?incident={iid}", headers=ALICE).json()
    assert [e["type"] for e in by_inc] == [A.STATE_CHANGE]
    by_type = env.client.get(f"/api/audit?type={A.VERIFICATION}", headers=ALICE).json()
    assert len(by_type) == 1

    env.kb.store({"incident_id": 1, "service": "orders-api", "category": "cpu_saturation",
                  "signature": ["a"], "outcome": "resolved"})
    env.kb.store({"incident_id": 2, "service": "postgres", "category": "crash", "signature": ["b"],
                  "outcome": "unresolved"})
    assert len(env.client.get("/api/knowledge", headers=ALICE).json()) == 2
    only = env.client.get("/api/knowledge?service=postgres&category=crash", headers=ALICE).json()
    assert [k["incident_id"] for k in only] == [2]


def test_services_hides_stale_collection_failure(env):
    # Live-server regression: one failed gateway /metrics scrape kept showing
    # collection_failure=1.0 forever, because the metric is only written on failure.
    now = time.time()
    env.db.insert_metric_samples([(now - 60, "gateway", "collection_failure", 1.0),
                                  (now - 60, "gateway", "cpu_percent", 3.0),
                                  (now, "gateway", "cpu_percent", 4.0),
                                  (now, "redis", "collection_failure", 1.0),
                                  (now, "redis", "container_up", 1.0)])
    svcs = {s["name"]: s for s in env.client.get("/api/services", headers=ALICE).json()}
    assert "collection_failure" not in svcs["gateway"]["metrics"]
    assert svcs["redis"]["metrics"]["collection_failure"] == 1.0


def test_services_report_error_budget_separately_from_status(env):
    # A service with a spent error budget is still `healthy`; the budget is its own field.
    now = time.time()
    env.graph.set_health("orders-api", "healthy")
    for i in range(100):
        env.db.insert_metric_sample(now - 1000 + i, "orders-api", "p95_latency_ms", 900.0 if i < 5 else 20.0)
    env.db.insert_metric_sample(now, "orders-api", "container_up", 1.0)
    svcs = {s["name"]: s for s in env.client.get("/api/services", headers=ALICE).json()}
    assert svcs["orders-api"]["status"] == "healthy"
    assert svcs["orders-api"]["error_budget"]["error_budget_status"] == "exhausted"
    assert "error_budget" not in svcs["redis"]  # no samples, nothing to report


def test_evidence_resolves_ids_to_rows(env):
    now = time.time()
    env.db.insert_metric_samples([(now, "orders-api", "cpu_percent", 91.5)])
    env.db.insert_log_line(now, "orders-api", "error", "boom")
    mid = env.db.query_one("SELECT id FROM metric_samples")["id"]
    lid = env.db.query_one("SELECT id FROM log_lines")["id"]
    m = env.client.get(f"/api/evidence/m:{mid}", headers=ALICE)
    assert m.status_code == 200
    assert m.json()["kind"] == "metric" and m.json()["value"] == 91.5
    assert env.client.get(f"/api/evidence/l:{lid}", headers=ALICE).json()["message"] == "boom"
    assert env.client.get("/api/evidence/e:999", headers=ALICE).status_code == 404
    assert env.client.get("/api/evidence/x:1", headers=ALICE).status_code == 422
    assert env.client.get("/api/evidence/m:1;drop", headers=ALICE).status_code == 422


def test_analytics_endpoints(env):
    now = time.time()
    env.db.insert_log_line(now - 20, "orders-api", "error", "connection refused to 10.0.0.1")
    env.db.insert_log_line(now - 10, "orders-api", "error", "connection refused to 10.0.0.2")
    pats = env.client.get("/api/logs/patterns?service=orders-api&window=5m", headers=ALICE).json()
    assert pats[0]["count"] == 2 and "<" in pats[0]["template"] or pats[0]["count"] == 2
    assert env.client.get("/api/predictions", headers=ALICE).json() == []
    cost = env.client.get("/api/cost/recommendations", headers=ALICE).json()
    assert set(cost) == {"recommendations", "utilization"}
    assert "slos" in env.client.get("/api/slo", headers=ALICE).json()
    assert 0 <= env.client.get("/api/resilience", headers=ALICE).json()["score"] <= 100
    iid = add_incident(env.db, "resolved")
    summary = env.client.get("/api/summary", headers=ALICE).json()
    assert summary["total"] == 1 and summary["counts_by_state"] == {"resolved": 1}
    value = env.client.get("/api/value", headers=ALICE).json()
    assert value["incidents"][0]["incident_id"] == iid
    assert env.client.get("/api/runbooks", headers=ALICE).json() == []


def test_prometheus_exposition_is_text(env):
    r = env.client.get("/api/metrics/prometheus", headers=ALICE)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/plain")
    assert "# HELP" in r.text and SECRET not in r.text


def test_missing_component_returns_503():
    e = build(predictor=None)
    assert e.client.get("/api/predictions", headers=ALICE).status_code == 503


def test_parse_window():
    assert parse_window("5m") == 300 and parse_window("1h") == 3600 and parse_window("45") == 45
    assert parse_window(None) == 900
    for bad in ("0", "abc", "25h", "-5m"):
        with pytest.raises(Exception):
            parse_window(bad)


# ----------------------------------------------------------------- websocket
def test_websocket_rejects_missing_or_invalid_token(env):
    for url in ("/api/ws", "/api/ws?token=forged"):
        with pytest.raises(WebSocketDisconnect):
            with env.client.websocket_connect(url):
                pass


def test_websocket_rejects_operator_outside_allowlist():
    e = build(Settings(allowed_operators=["alice@example.com"]))
    with pytest.raises(WebSocketDisconnect):
        with e.client.websocket_connect("/api/ws?token=bob-token"):
            pass


def test_websocket_streams_audit_pipeline_and_metric_events(env):
    with env.client.websocket_connect("/api/ws?token=alice-token") as ws:
        env.audit.append(A.STATE_CHANGE, incident_id=3, payload={"to": "investigating"})
        ev = ws.receive_json()
        assert ev["type"] == "audit" and ev["data"]["incident_id"] == 3
        assert ev["data"]["payload"] == {"to": "investigating"}

        env.pipeline.emit("incident", {"id": 3, "state": "investigating"})
        env.pipeline.emit("approval", {"id": 1, "status": "pending"})
        env.pipeline.emit("alert", {"kind": "raised", "service": "orders-api"})
        env.pipeline.emit("unknown", {"x": 1})  # not part of the stream
        got = [ws.receive_json() for _ in range(3)]
        assert [g["type"] for g in got] == ["incident", "approval", "alert"]
        assert got[0]["data"] == {"id": 3, "state": "investigating"}

        for cb in env.collector.subscribers:
            cb([MetricSample(ts=1.0, service="gateway", metric="cpu_percent", value=7.0)])
        m = ws.receive_json()
        assert m["type"] == "metric" and m["data"][0]["service"] == "gateway"
        ws.close()
        wait_until(lambda: env.app.state.broadcaster.connection_count == 0)


def test_websocket_events_are_broadcast_to_every_client(env):
    with env.client.websocket_connect("/api/ws?token=alice-token") as a, \
            env.client.websocket_connect("/api/ws?token=bob-token") as b:
        env.audit.append(A.CONFIG_CHANGE, payload={"setting": "x"})
        assert a.receive_json()["type"] == "audit" and b.receive_json()["type"] == "audit"
        a.close(); b.close()
        wait_until(lambda: env.app.state.broadcaster.connection_count == 0)


def test_websocket_public_read_only_allows_anonymous_but_not_bad_token():
    e = build(Settings(public_read_only=True))
    with e.client.websocket_connect("/api/ws") as ws:
        e.audit.append(A.CONFIG_CHANGE, payload={})
        assert ws.receive_json()["type"] == "audit"
        ws.close()
        wait_until(lambda: e.app.state.broadcaster.connection_count == 0)
    with pytest.raises(WebSocketDisconnect):
        with e.client.websocket_connect("/api/ws?token=forged"):
            pass


def test_closed_websocket_is_removed_from_broadcaster(env):
    broadcaster = env.app.state.broadcaster
    with env.client.websocket_connect("/api/ws?token=alice-token") as ws:
        assert broadcaster.connection_count == 1
        ws.close()
        wait_until(lambda: broadcaster.connection_count == 0)
    assert broadcaster.connection_count == 0
    env.audit.append(A.CONFIG_CHANGE, payload={})  # publishing with no clients must not fail


async def test_broadcaster_drops_slow_or_dead_connections():
    b = Broadcaster(queue_size=2)
    slow, healthy = b.register(), b.register()
    for i in range(3):
        b.publish({"type": "audit", "n": i})
        if i < 2:
            healthy.queue.get_nowait()
    assert b.connection_count == 1  # the slow connection overflowed and was dropped
    assert slow.closed and (await slow.queue.get()) is not None
    b.unregister(healthy)
    assert b.connection_count == 0


async def test_broadcaster_publish_from_another_thread_reaches_connection():
    b = Broadcaster()
    conn = b.register()
    await asyncio.to_thread(b.publish, {"type": "audit", "n": 1})
    assert (await asyncio.wait_for(conn.queue.get(), 2)) == {"type": "audit", "n": 1}


# ----------------------------------------------------------------- deployment mirror
def test_deployments_rows_are_mirrored_into_events():
    db = Database(":memory:")
    dep = db.insert("deployments", {"service": "orders-api", "image_tag": "faulty",
                                    "previous_tag": "latest", "ts": 123.0})
    [ev] = db.query("SELECT * FROM events")
    assert (ev["ts"], ev["service"], ev["type"]) == (123.0, "orders-api", "deployment")
    import json
    assert json.loads(ev["detail"]) == {"deployment_id": dep, "image_tag": "faulty",
                                        "previous_tag": "latest", "kind": "deploy"}
    db.insert("incidents", {"state": "open", "created_ts": 1.0})  # other tables are not mirrored
    assert len(db.query("SELECT * FROM events")) == 1


async def test_fault_injector_and_executor_deployments_reach_events():
    from sentinel.executor import Executor
    from sentinel.models import RecoveryAction
    db = Database(":memory:")
    audit = AuditLog(db)
    docker = FakeDockerClient.demo()
    inj = FaultInjector(docker, FakeHttpClient(), db, audit)
    await inj.inject("bad_deployment")
    ev = db.query("SELECT * FROM events WHERE type='deployment'")
    assert len(ev) == 1 and ev[0]["service"] == "orders-api" and '"faulty"' in ev[0]["detail"]

    settings = Settings()
    guards = Safeguards(db, audit, settings)
    ex = Executor(docker, db, audit, guards, settings)
    aid = db.insert("actions", {"type": "rollback", "target": "orders-api", "status": "planned",
                                "created_ts": time.time(), "incident_id": 1})
    from sentinel.models import RecoveryAction as RA
    act = RA(id=aid, incident_id=1, type="rollback", target="orders-api")
    ap = ApprovalService(db, audit, settings).create(act, 1)
    ApprovalService(db, audit, settings).approve(ap.id, "alice")
    res = await ex.apply(act)
    assert res.status == "executed", res.detail
    import json
    evs = db.query("SELECT * FROM events WHERE type='deployment' ORDER BY id")
    assert len(evs) == 2
    d0, d1 = (json.loads(e["detail"]) for e in evs)
    assert (d0["kind"], d0["image_tag"], d0["previous_tag"]) == ("deploy", "faulty", "latest")
    assert (d1["kind"], d1["image_tag"], d1["previous_tag"]) == ("rollback", "latest", "faulty")
    assert len(db.query("SELECT * FROM deployments")) == 2

    # a reset restores the baseline: one 'restore' event, no deployments row
    await inj.inject("bad_deployment")
    n_rows = len(db.query("SELECT * FROM deployments"))
    await inj.reset()
    restores = [json.loads(e["detail"]) for e in db.query("SELECT * FROM events WHERE type='deployment'")
                if json.loads(e["detail"])["kind"] == "restore"]
    assert len(restores) == 1
    assert (restores[0]["image_tag"], restores[0]["previous_tag"]) == ("latest", "faulty")
    assert len(db.query("SELECT * FROM deployments")) == n_rows


