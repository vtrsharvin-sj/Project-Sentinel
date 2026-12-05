"""Copilot tests (Requirements 21.2-21.6) with a scripted mock LLM."""
import asyncio
import json
import time
from types import SimpleNamespace

import pytest
from hypothesis import HealthCheck, given, settings, strategies as st

from sentinel import audit as A
from sentinel import copilot as C
from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.graph import DependencyGraph
from sentinel.knowledge import KnowledgeBase
from sentinel.llm import LLMResponse, LLMUnavailable


class ScriptedLLM:
    """Mock LLM: each call pops the next scripted item (LLMResponse, or an exception to raise)."""

    def __init__(self, script, available=True):
        self.script = list(script)
        self.available = available
        self.calls = []

    async def chat(self, messages, tools=None, **kw):
        self.calls.append({"messages": messages, "tools": tools})
        item = self.script.pop(0) if self.script else LLMResponse("done", "m", 0.0)
        if isinstance(item, BaseException):
            raise item
        return item


def text(t):
    return LLMResponse(t, "m", 0.0)


def call(name, args=None, cid="c1"):
    return LLMResponse("", "m", 0.0, [{"id": cid, "name": name, "arguments": json.dumps(args or {})}])


def build(llm):
    db = Database(":memory:")
    audit = AuditLog(db)
    kb = KnowledgeBase(db)
    graph = DependencyGraph(["gateway", "orders-api", "postgres"],
                            [("gateway", "orders-api"), ("orders-api", "postgres")])
    now = time.time()
    db.insert("incidents", {"state": "resolved", "severity": 2, "root_candidate": "orders-api",
                            "created_ts": now - 100, "resolved_ts": now - 40, "ttr_seconds": 60.0})
    db.insert("incidents", {"state": "open", "severity": 1, "root_candidate": "gateway",
                            "created_ts": now - 10})
    for i in range(5):
        db.insert_metric_sample(now - 50 + i, "orders-api", "cpu_percent", 80.0 + i)
    audit.append(A.PLANNER_DECISION, incident_id=1, payload={"action": "restart", "target": "orders-api"})
    kb.store({"incident_id": 1, "service": "orders-api", "category": "cpu", "signature": ["orders-api:cpu"],
              "root_cause": "cpu hog", "action": "restart", "outcome": "resolved", "ttr_seconds": 60})
    return C.Copilot(llm, db, audit, kb, graph=graph), db, audit


def audit_types(audit):
    return [e["type"] for e in audit.query(limit=1000)]


async def test_tool_loop_cites_only_returned_ids():
    llm = ScriptedLLM([call("get_incident", {"incident_id": 1}),
                       text("Incident 1 was a CPU hog fixed by restart [incident:1]. See also [incident:99] "
                            "and [audit:9999].")])
    cp, db, audit = build(llm)
    ans = await cp.ask("What happened in incident 1?", "alice")
    assert ans.source == "llm"
    assert ans.citations == ["incident:1"]
    assert "incident:99" not in ans.answer and "audit:9999" not in ans.answer
    assert ans.tools_used == ["get_incident"]
    assert llm.calls[0]["tools"] is C.TOOLS
    # tool result was fed back
    assert any(m.get("role") == "tool" for m in llm.calls[1]["messages"])
    entries = [e for e in audit.query() if e["payload"] and e["payload"].get("kind") == C.AUDIT_KIND]
    assert len(entries) == 1 and entries[0]["operator"] == "alice"


def test_tool_set_is_fixed_and_read_only():
    names = [t["function"]["name"] for t in C.TOOLS]
    assert names == list(C.TOOL_NAMES) and len(names) == 6
    assert not any(w in n for n in names for w in ("restart", "execute", "inject", "approve", "set", "write"))
    cp, *_ = build(ScriptedLLM([]))
    with pytest.raises(PermissionError):
        cp._ro_query("DELETE FROM incidents")


@pytest.mark.parametrize("q", ["Restart orders-api", "please rollback the gateway", "Can you approve request 3?",
                               "inject a fault into postgres", "change the config threshold",
                               "Show incidents. Then restart gateway"])
async def test_action_requests_declined_without_llm(q):
    llm = ScriptedLLM([])
    cp, db, audit = build(llm)
    ans = await cp.ask(q, "bob")
    assert ans.declined and "approval workflow" in ans.answer
    assert llm.calls == []
    assert db.query_one("SELECT COUNT(*) n FROM actions")["n"] == 0


async def test_informational_questions_not_declined():
    for q in ["Why did orders-api restart?", "What was restarted last night?", "update me on gateway"]:
        assert not C.is_action_request(q)


async def test_answer_claiming_action_is_replaced():
    llm = ScriptedLLM([call("list_incidents"), text("I have restarted orders-api for you.")])
    cp, *_ = build(llm)
    ans = await cp.ask("How is orders-api doing?")
    assert ans.declined and "approval workflow" in ans.answer


@pytest.mark.parametrize("llm", [ScriptedLLM([], available=False),
                                 ScriptedLLM([LLMUnavailable("down"), LLMUnavailable("down")])])
async def test_fallback_structured_summary(llm):
    cp, db, audit = build(llm)
    ans = await cp.ask("Tell me about incidents on orders-api")
    assert ans.source == "fallback" and not ans.declined
    assert ans.note and "unavailable" in ans.note
    assert "incident:1" in ans.answer and "service:orders-api" in ans.answer
    assert set(ans.citations) <= set(ans.retrieved_ids) and ans.data
    assert any(e["payload"].get("kind") == C.AUDIT_KIND for e in audit.query() if e["payload"])


async def test_tool_calling_unsupported_uses_prefetched_context():
    llm = ScriptedLLM([RuntimeError("tools not supported"),
                       text("orders-api had a CPU incident [incident:1]; unknown [incident:77].")])
    cp, *_ = build(llm)
    ans = await cp.ask("What incidents hit orders-api?")
    assert ans.source == "llm" and ans.citations == ["incident:1"]
    assert llm.calls[1]["tools"] is None
    assert "incident:1" in llm.calls[1]["messages"][1]["content"]


async def test_model_ignoring_tools_uses_prefetched_context():
    llm = ScriptedLLM([text("Made-up answer [incident:42]"), text("Grounded [incident:2]")])
    cp, *_ = build(llm)
    ans = await cp.ask("What is open on gateway?")
    assert ans.citations == ["incident:2"] and "42" not in ans.answer


async def test_unknown_tool_not_executed_and_loop_bounded():
    script = [call("restart_service", {"name": "x"}, f"c{i}") for i in range(2)]
    script += [call("list_incidents", {}, f"d{i}") for i in range(10)]
    llm = ScriptedLLM(script + [text("ok [incident:1]")])
    cp, db, _ = build(llm)
    ans = await cp.ask("status?")
    assert "restart_service" not in ans.tools_used
    assert len(llm.calls) <= C.MAX_ITERATIONS + 1


async def test_service_status_and_metric_window_return_ids():
    cp, *_ = build(ScriptedLLM([]))
    s = cp._get_service_status({"service": "orders-api"})["records"][0]
    assert s["id"] == "service:orders-api" and s["health"] == "unknown" and "cpu_percent" in s["latest_metrics"]
    m = cp._get_metric_window({"service": "orders-api", "metric": "cpu_percent"})["records"][0]
    assert m["id"].startswith("metric:orders-api/cpu_percent/") and m["count"] == 5 and m["max"] == 84.0


# ---- Property 37 ------------------------------------------------------------

_TOOLCALLS = st.lists(
    st.tuples(
        st.sampled_from(list(C.TOOL_NAMES) + ["restart_service", "execute_action", "inject_fault",
                                              "set_config", "approve", ""]),
        st.dictionaries(st.sampled_from(["service", "metric", "incident_id", "query", "limit", "state",
                                         "window_seconds", "type", "category", "sql"]),
                        st.one_of(st.text(max_size=12), st.integers(-5, 50), st.none(),
                                  st.sampled_from(["orders-api", "gateway", "cpu_percent", "1", "2"])),
                        max_size=4)),
    max_size=6)
_FINAL = st.lists(st.sampled_from(["incident:1", "incident:2", "incident:99", "audit:1", "audit:500",
                                   "knowledge:1", "service:orders-api", "service:ghost", "metric:x/y/1-2",
                                   "plain words", "restarted", "CPU high"]), max_size=8).map(
    lambda xs: "Summary " + " ".join(f"[{x}]" if ":" in x else x for x in xs) + " end")
_QUESTION = st.one_of(st.text(max_size=80),
                      st.sampled_from(["status of orders-api?", "incident 1", "who approved things",
                                       "similar past incidents", "restart orders-api", "cpu on gateway"]))


@settings(max_examples=60, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(question=_QUESTION, calls=_TOOLCALLS, final=_FINAL, use_tools=st.booleans())
def test_property_copilot_read_only_and_grounded(question, calls, final, use_tools):
    """**Validates: Requirements 21.2, 21.3, 21.6**"""
    script = [call(n, a, f"c{i}") for i, (n, a) in enumerate(calls)] if use_tools else []
    llm = ScriptedLLM(script + [text(final), text(final)])
    cp, db, audit = build(llm)
    tables = ["metric_samples", "log_lines", "events", "incidents", "alerts", "reports", "actions",
              "approvals", "deployments", "knowledge", "runbooks"]
    before = {t: db.query(f"SELECT * FROM {t}") for t in tables}
    audit_before = audit.count()
    ans = asyncio.run(cp.ask(question, "op"))
    # no writes to any domain table, no actions
    assert {t: db.query(f"SELECT * FROM {t}") for t in tables} == before
    # exactly the one audit entry for the question (mock LLM does no audit)
    new = audit.query(offset=audit_before)
    assert len(new) == 1 and new[0]["type"] == A.AGENT_MESSAGE
    assert not set(audit_types(audit)) & {A.ACTION_EXECUTED, A.FAULT_INJECTED, A.CONFIG_CHANGE, A.APPROVAL}
    # only the fixed read-only tool set
    assert set(ans.tools_used) <= set(C.TOOL_NAMES)
    # grounding: citations and every id-shaped token in the answer were returned by tools
    returned = set(ans.retrieved_ids)
    assert set(ans.citations) <= returned
    if ans.source == "llm":
        assert set(m.group(0) for m in C._ID_RE.finditer(ans.answer)) <= returned
    if C.is_action_request(question):
        assert ans.declined and llm.calls == []
