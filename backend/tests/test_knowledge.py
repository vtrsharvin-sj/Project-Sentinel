import pytest

from sentinel.db import Database
from sentinel.knowledge import KnowledgeBase, jaccard, similarity


@pytest.fixture
def kb():
    db = Database(":memory:")
    yield KnowledgeBase(db)
    db.close()


def entry(**kw):
    base = dict(incident_id=1, service="orders-api", category="resource_exhaustion",
                signature=["orders-api:cpu"], root_cause="cpu hog", action="restart",
                outcome="resolved", ttr_seconds=12.0)
    base.update(kw)
    return base


def test_store_resolved_and_escalated(kb):
    kb.store(entry())
    kb.store(entry(incident_id=2, outcome="escalated", action=None, ttr_seconds=None))
    rows = kb.list()
    assert [r["outcome"] for r in rows] == ["unresolved", "resolved"]
    assert rows[1]["ttr_seconds"] == 12.0 and rows[1]["signature"] == ["orders-api:cpu"]


def test_store_rejects_bad_outcome(kb):
    with pytest.raises(ValueError):
        kb.store(entry(outcome="open"))


def test_jaccard_and_similarity():
    assert jaccard(["a", "b"], ["b", "c"]) == pytest.approx(1 / 3)
    assert jaccard([], []) == 0.0
    q = entry()
    assert similarity(q, q) == pytest.approx(1.0)
    assert similarity(q, entry(service="gateway", category="x", signature=["z"])) == 0.0


def test_find_similar_limit_order_and_tiebreak(kb):
    kb.store(entry(incident_id=1))  # perfect match, older
    kb.store(entry(incident_id=2))  # perfect match, newer -> first
    kb.store(entry(incident_id=3, signature=["other"]))  # service+category only
    kb.store(entry(incident_id=4, service="gateway", category="net", signature=["q"]))
    res = kb.find_similar(entry(incident_id=99))
    assert len(res) == 3
    assert [r["incident_id"] for r in res[:2]] == [2, 1]
    scores = [r["similarity"] for r in res]
    assert scores == sorted(scores, reverse=True)


def test_find_similar_empty(kb):
    assert kb.find_similar(entry()) == []


def test_success_for_skips_unresolved(kb):
    kb.store(entry(incident_id=1, action="restart"))
    kb.store(entry(incident_id=2, outcome="unresolved", action="scale"))
    best = kb.success_for(entry(incident_id=99))
    assert best["incident_id"] == 1 and best["action"] == "restart"
    assert kb.success_for(entry(incident_id=1)) is None


def test_list_filters(kb):
    kb.store(entry(incident_id=1))
    kb.store(entry(incident_id=2, service="gateway", category="net"))
    assert len(kb.list(service="gateway")) == 1
    assert len(kb.list(category="resource_exhaustion")) == 1
    assert len(kb.list(service="gateway", category="resource_exhaustion")) == 0
