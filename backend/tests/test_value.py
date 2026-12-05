import pytest
from hypothesis import given, strategies as st

from sentinel.config import Settings
from sentinel.db import Database
from sentinel.value import ValueCalculator, downtime_avoided, downtime_cost

secs = st.floats(0, 1e6, allow_nan=False)
rate = st.floats(0, 1e4, allow_nan=False)


# Feature: project-sentinel, Property 41: Business value arithmetic
# **Validates: Requirements 24.3, 24.4**
@given(secs, secs, rate, st.floats(0.1, 10))
def test_property_41_cost_non_negative_and_linear(d, _x, c, k):
    assert downtime_cost(d, c) >= 0
    assert downtime_cost(d * k, c) == pytest.approx(k * downtime_cost(d, c), rel=1e-9, abs=1e-9)
    assert downtime_cost(d, c) == pytest.approx(d / 60 * c, rel=1e-9, abs=1e-9)


@given(secs, secs)
def test_property_41_avoided_floored(baseline, ttr):
    assert downtime_avoided(baseline, ttr) == max(0.0, baseline - ttr)
    assert downtime_avoided(baseline, ttr) >= 0


def test_defaults_and_examples():
    s = Settings()
    assert (s.cost_per_minute, s.manual_baseline_seconds) == (100, 900)
    assert downtime_cost(120, 100) == 200
    assert downtime_avoided(900, 60) == 840
    assert downtime_avoided(900, 1000) == 0


def test_value_calculator_summary():
    db = Database(":memory:")
    db.insert("incidents", {"state": "resolved", "severity": 1, "created_ts": 1000.0,
                            "resolved_ts": 1060.0, "ttr_seconds": 60.0})
    db.insert("incidents", {"state": "escalated", "severity": 1, "created_ts": 2000.0})
    db.insert("incidents", {"state": "resolved", "severity": 1, "created_ts": 3000.0,
                            "resolved_ts": 4200.0, "ttr_seconds": 1200.0})
    out = ValueCalculator(db, Settings()).summary(now=2120.0)
    by_id = {i["incident_id"]: i for i in out["incidents"]}
    assert by_id[1]["downtime_cost"] == pytest.approx(100.0)
    assert by_id[1]["downtime_avoided"] == 840
    assert by_id[2]["downtime_avoided"] == 0
    assert by_id[2]["duration_seconds"] == 120.0
    assert by_id[3]["downtime_avoided"] == 0
    assert out["total_downtime_avoided_seconds"] == 840
    assert out["total_cost_incurred"] == pytest.approx(100 + 200 + 2000)
    assert out["autonomous_resolution_rate"] == pytest.approx(2 / 3)
    assert out["mttr_seconds"] == pytest.approx(630.0)
    assert out["mttd_seconds"] is None


def test_value_calculator_empty():
    out = ValueCalculator(Database(":memory:"), Settings()).summary()
    assert out["incidents"] == [] and out["total_cost_incurred"] == 0
    assert out["autonomous_resolution_rate"] == 0.0
