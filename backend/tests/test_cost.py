from hypothesis import given, settings as hsettings, strategies as st

from sentinel.config import Settings
from sentinel.cost import CostOptimizer
from sentinel.db import Database

S = Settings()
NOW = 10_000.0
LIMITS = {"api": {"cpu_percent": 100.0, "memory_bytes": 1000.0 * 1024 * 1024}}


def put(db, service, metric, values):
    for i, v in enumerate(values):
        db.insert_metric_sample(NOW - 100 + i, service, metric, v)


def test_over_provisioned_flagged_with_saving():
    db = Database(":memory:")
    put(db, "api", "cpu_percent", [5, 10, 20])
    put(db, "api", "memory_bytes", [800 * 1024 * 1024] * 3)
    put(db, "api", "request_rate", [10, 12, 9])
    recs = CostOptimizer(db, S, LIMITS).recommendations(NOW)
    assert [r["resource"] for r in recs] == ["cpu_percent"]
    r = recs[0]
    assert r["kind"] == "over_provisioned" and r["current_limit"] == 100.0
    assert r["observed"]["peak"] == 20 and r["proposed_limit"] == 30.0
    assert abs(r["estimated_saving_percent"] - 70.0) < 1e-9 and r["applied"] is False


def test_idle_flagged():
    db = Database(":memory:")
    put(db, "api", "cpu_percent", [0.1, 0.2])
    put(db, "api", "memory_bytes", [900 * 1024 * 1024] * 2)
    put(db, "api", "request_rate", [0, 0])
    recs = CostOptimizer(db, S, LIMITS).recommendations(NOW)
    assert recs and all(r["idle"] for r in recs)


def test_no_data_no_recommendation_and_utilization():
    db = Database(":memory:")
    opt = CostOptimizer(db, S, LIMITS)
    assert opt.recommendations(NOW) == []
    put(db, "api", "cpu_percent", [10, 50])
    u = opt.utilization("api", NOW)
    assert u["resources"]["cpu_percent"]["avg"] == 30 and u["resources"]["cpu_percent"]["peak_pct"] == 50


@hsettings(max_examples=60, deadline=None)
@given(vals=st.lists(st.floats(0, 100), min_size=1, max_size=20))
def test_property_flag_iff_peak_below_fraction_and_advisory(vals):
    """**Validates: Requirements 18.4, 18.5, 18.6**"""
    db = Database(":memory:")
    put(db, "api", "cpu_percent", vals)
    put(db, "api", "request_rate", [50] * len(vals))  # busy, never idle
    before = db.query("SELECT * FROM metric_samples")
    recs = CostOptimizer(db, S, {"api": {"cpu_percent": 100.0}}).recommendations(NOW)
    flagged = bool(recs)
    assert flagged == (max(vals) < S.overprovision_peak_fraction * 100.0)
    for r in recs:
        assert 0 <= r["estimated_saving_percent"] <= 100 and r["proposed_limit"] <= r["current_limit"]
    assert db.query("SELECT * FROM metric_samples") == before
