import asyncio
import json

import pytest
from hypothesis import HealthCheck, given, settings, strategies as st

from sentinel import audit as A
from sentinel import reports
from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.llm import LLMUnavailable
from sentinel.postmortem import (PostmortemService, Review, ReviewAction, ReviewFacts,
                                 build_facts, fact_check)
from sentinel.report import RootCauseReport

RC = RootCauseReport(root_cause="cpu hog on gateway", category="cpu_saturation",
                     affected_service="gateway", confidence=0.8, evidence=["m:1"],
                     recommended_action_type="restart")


class FakeLLM:
    def __init__(self, reply=None, error=None, available=True):
        self.reply, self.error, self.available, self.model = reply, error, available, "fake"

    async def chat_json(self, system, user, **kw):
        if self.error:
            raise self.error
        return self.reply


@pytest.fixture()
def db(tmp_path):
    d = Database(tmp_path / "t.db")
    yield d
    d.close()


def make(db, state="resolved", created=100.0, ttr=60.0, status="executed"):
    iid = db.insert("incidents", {"state": state, "created_ts": created,
                                  "resolved_ts": created + ttr if state == "resolved" else None,
                                  "ttr_seconds": ttr if state == "resolved" else None})
    db.insert("reports", {"incident_id": iid, "source": "llm", "model": "m",
                          "json": RC.model_dump_json(), "created_ts": created + 5})
    db.insert("actions", {"incident_id": iid, "type": "restart", "target": "gateway", "reason": "cpu",
                          "status": status, "attempt": 1, "created_ts": created + 10})
    return iid


def svc(db, llm):
    return PostmortemService(llm, db, AuditLog(db), reports)


GOOD = json.dumps({"what_happened": "CPU spike", "impact": "slow", "root_cause": "hog",
                   "actions_taken": "restart", "what_worked": "restart", "what_didnt": "nothing",
                   "follow_up": "add limits", "service": "WRONG", "outcome": "escalated"})


def test_llm_review_is_fact_checked_and_stored(db):
    iid = make(db)
    r = asyncio.run(svc(db, FakeLLM(GOOD)).generate_review(iid))
    assert r.source == "llm" and r.what_happened == "CPU spike"
    assert r.service == "gateway" and r.outcome == "resolved"
    assert r.created_ts == 100.0 and r.resolved_ts == 160.0
    assert svc(db, FakeLLM()).get_review(iid) == r


@pytest.mark.parametrize("llm", [FakeLLM(error=LLMUnavailable("x")), FakeLLM("not json"),
                                 FakeLLM(available=False), FakeLLM("{}")])
def test_template_fallback(db, llm):
    iid = make(db)
    r = asyncio.run(svc(db, llm).generate_review(iid))
    assert r.source == "template" and "gateway" in r.what_happened
    assert [a.type for a in r.actions] == ["restart"]


def test_runbook_create_update_and_idempotent(db):
    s = svc(db, FakeLLM())
    a = make(db, ttr=60.0)
    rb = s.update_runbook(a)
    assert rb.category == "cpu_saturation" and rb.times_used == 1
    assert rb.steps == [{"order": 1, "action_type": "restart", "target": "gateway"}]
    s.update_runbook(a)
    b = make(db, created=500.0, ttr=100.0)
    rb = s.update_runbook(b)
    assert rb.times_used == 2 and rb.average_ttr_seconds == 80.0 and rb.last_used_ts == 600.0
    assert len(s.list_runbooks()) == 1


def test_no_runbook_without_success_or_resolution(db):
    s = svc(db, FakeLLM())
    assert s.update_runbook(make(db, status="failed")) is None
    assert s.update_runbook(make(db, state="escalated")) is None
    assert s.list_runbooks() == []


def test_auto_runs_on_resolution(db):
    iid = make(db)
    s = svc(db, FakeLLM(GOOD))

    async def go():
        s.attach()
        s.audit.append(A.STATE_CHANGE, incident_id=iid, payload={"from": "verifying", "to": "resolved"})
        await asyncio.gather(*list(s._tasks))

    asyncio.run(go())
    assert s.get_review(iid) is not None and len(s.list_runbooks()) == 1


# -- Property 38 ---------------------------------------------------------------------

_txt = st.text(max_size=12)
_ts = st.none() | st.floats(min_value=0, max_value=1e9, allow_nan=False)
_act = st.builds(ReviewAction, type=_txt, target=_txt, status=_txt, ts=_ts)
_facts = st.builds(ReviewFacts, incident_id=st.integers(1, 1000),
                   state=st.sampled_from(["resolved", "escalated", "remediating"]),
                   service=st.none() | _txt, category=st.none() | _txt, created_ts=_ts,
                   resolved_ts=_ts, actions=st.lists(_act, max_size=5))
_review = st.builds(Review, incident_id=st.integers(), source=st.sampled_from(["llm", "template"]),
                    what_happened=_txt, service=st.none() | _txt, category=st.none() | _txt,
                    outcome=_txt, created_ts=_ts, resolved_ts=_ts, actions=st.lists(_act, max_size=5))


@settings(max_examples=100, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(review=_review, facts=_facts)
def test_property_38_review_facts_match_stored(review, facts):
    """**Validates: Requirements 22.3**"""
    out = fact_check(review, facts)
    assert out.service == facts.service and out.category == facts.category
    assert out.outcome == facts.state
    assert out.created_ts == facts.created_ts and out.resolved_ts == facts.resolved_ts
    assert [(a.type, a.target, a.status, a.ts) for a in out.actions] == \
           [(a.type, a.target, a.status, a.ts) for a in facts.actions]
    assert out.what_happened == review.what_happened  # narrative untouched


def test_build_facts_from_db(db):
    iid = make(db)
    f = build_facts(db, iid)
    assert f.service == "gateway" and f.created_ts == 100.0 and f.actions[0].type == "restart"
