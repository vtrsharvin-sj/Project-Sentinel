import pytest

from sentinel.correlator import Correlator, rank_order, severity_score, magnitude
from sentinel.db import Database
from sentinel.graph import DependencyGraph
from sentinel.models import Alert

CONFIG = {"services": {
    "gateway": {"depends_on": ["orders-api"], "criticality": 1.0},
    "orders-api": {"depends_on": ["postgres", "redis"], "criticality": 0.8},
    "postgres": {"criticality": 0.9},
    "redis": {"criticality": 0.5},
}}


@pytest.fixture
def cor():
    db = Database(":memory:")
    yield Correlator(db, DependencyGraph.from_config(CONFIG))
    db.close()


def alert(service, t=100.0, method="zscore", observed=2.0, baseline=1.0):
    return Alert(service=service, metric="cpu", observed=observed, baseline=baseline,
                 method=method, first_ts=t, last_ts=t)


def test_cascade_is_one_incident_with_postgres_root(cor):
    a = cor.attach(alert("gateway", 100))
    b = cor.attach(alert("orders-api", 101))
    c = cor.attach(alert("postgres", 102))
    assert a.id == b.id == c.id
    assert c.root_candidate == "postgres"
    assert c.state == "open"
    assert cor.db.get("incidents", c.id)["type"] == "active"
    assert len(c.alerts) == 3
    assert c.rank == 1


def test_unrelated_services_make_separate_incidents(cor):
    a = cor.attach(alert("postgres", 100))
    b = cor.attach(alert("redis", 101))  # siblings: not ancestor/descendant
    assert a.id != b.id


def test_predicted_incident_and_upgrade(cor):
    p = cor.attach(alert("postgres", 100, method="predictive"))
    assert cor.db.get("incidents", p.id)["type"] == "predicted"
    q = cor.attach(alert("orders-api", 101))
    assert q.id == p.id
    assert cor.db.get("incidents", p.id)["type"] == "active"


def test_predictive_alert_does_not_join_active_incident(cor):
    a = cor.attach(alert("postgres", 100))
    b = cor.attach(alert("postgres", 101, method="predictive"))
    assert a.id != b.id


def test_predicted_severity_lower():
    for m, b, c in [(1, 1, 1), (0.5, 0.25, 0.9), (0.01, 0.01, 0.01), (0, 0, 0)]:
        act = severity_score(m, b, c)
        pred = severity_score(m, b, c, predicted=True)
        assert pred < act or act == 0
    assert severity_score(1, 1, 1) == 100
    assert severity_score(5, 5, 5) == 100
    assert magnitude([]) == 0


def test_severity_formula(cor):
    inc = cor.attach(alert("postgres", 100, observed=3.0, baseline=1.0))  # deviation huge -> mag 1
    # 100*(0.5*1 + 0.3*(1/4) + 0.2*0.9)
    assert inc.severity == severity_score(1.0, 0.25, 0.9) == 76


def test_ranking_and_persistence(cor):
    low = cor.attach(alert("redis", 100, observed=1.1, baseline=1.0))
    high = cor.attach(alert("postgres", 101, observed=5.0, baseline=1.0))
    ranks = {r["id"]: r["rank"] for r in cor.db.query("SELECT id, rank FROM incidents")}
    assert ranks[high.id] == 1 and ranks[low.id] == 2
    out = rank_order([{"id": 1, "severity": 5, "created_ts": 2}, {"id": 2, "severity": 5, "created_ts": 1}])
    assert [i["id"] for i in out] == [2, 1]


def test_close_when_all_cleared(cor):
    inc = cor.attach(alert("postgres", 100))
    closed = cor.clear_alert(inc.alerts[0].id, now=160)
    assert closed.state == "resolved" and closed.ttr_seconds == 60
    nxt = cor.attach(alert("postgres", 200))
    assert nxt.id != inc.id
    assert nxt.rank == 1
