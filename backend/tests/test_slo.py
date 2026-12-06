"""Tests for the SLO engine and Resilience_Score (Requirements 20.1-20.4)."""
import math

from hypothesis import given, strategies as st

from sentinel import slo
from sentinel.config import Settings
from sentinel.db import Database

unit = st.floats(min_value=-2, max_value=3, allow_nan=False)
pos = st.floats(min_value=0, max_value=1e6, allow_nan=False)


# **Validates: Requirements 20.4**
@given(unit, st.one_of(st.none(), pos), pos, unit, unit)
def test_resilience_bounds(s, m, b, a, p):
    assert 0 <= slo.resilience_score(s, m, b, a, p) <= 100


# **Validates: Requirements 20.4**
@given(unit, unit, pos, pos, unit, unit)
def test_resilience_monotonic(x, y, m1, m2, a, p):
    lo, hi = sorted((x, y))
    assert slo.resilience_score(lo, 10, 100, a, p) <= slo.resilience_score(hi, 10, 100, a, p)
    assert slo.resilience_score(a, 10, 100, lo, p) <= slo.resilience_score(a, 10, 100, hi, p)
    assert slo.resilience_score(a, 10, 100, p, lo) <= slo.resilience_score(a, 10, 100, p, hi)
    fast, slow = sorted((m1, m2))  # lower MTTR never scores worse
    assert slo.resilience_score(a, slow, 100, p, x) <= slo.resilience_score(a, fast, 100, p, x)


# **Validates: Requirements 20.2**
@given(pos, pos, pos)
def test_error_budget_nonneg_nonincreasing(b1, b2, allowed):
    lo, hi = sorted((b1, b2))
    assert slo.error_budget_remaining(lo, allowed) >= slo.error_budget_remaining(hi, allowed) >= 0


# **Validates: Requirements 20.3**
@given(st.floats(0, 100, allow_nan=False), st.floats(0, 100, allow_nan=False))
def test_burn_alert_iff_exceeds(burn, thr):
    assert slo.burn_alert(burn, thr) == (burn > thr)


def test_pure_examples():
    assert slo.resilience_score(1, 0, 900, 1, 1) == 100
    assert slo.resilience_score(0, 900, 900, 0, 0) == 0
    assert slo.compliance(99, 100) == 0.99 and slo.compliance(0, 0) == 1.0
    assert slo.error_budget_remaining(1, 2) == 0.5 and slo.error_budget_remaining(5, 2) == 0.0
    assert slo.burn_rate(0.01, 0.005) == 2.0
    assert slo.burn_rate(0.1, 0) == math.inf and slo.burn_rate(0, 0) == 0.0


def _engine():
    db = Database(":memory:")
    return db, slo.SloEngine(db, Settings(), window_seconds=3600)


def test_engine_defaults_and_burn_alert():
    db, eng = _engine()
    now = 10_000.0
    for i in range(100):  # 10 bad of 100 health samples, latency always fine
        db.insert_metric_sample(now - 100 + i, "orders-api", "health_ok", 0.0 if i < 10 else 1.0)
        db.insert_metric_sample(now - 100 + i, "orders-api", "p95_latency_ms", 100.0)
    res = {r["slo"]: r for r in eng.evaluate(now)}
    av, lat = res["availability"], res["latency"]
    assert av["objective"] == 99.5 and av["compliance"] == 0.9
    assert av["error_budget_remaining_pct"] == 0.0
    assert math.isclose(av["burn_rate"], 0.1 / 0.005) and av["alerting"]
    assert lat["compliance"] == 1.0 and lat["burn_rate"] == 0 and not lat["alerting"]
    alerts = db.query("SELECT * FROM alerts WHERE method='burn_rate'")
    assert len(alerts) == 1 and alerts[0]["service"] == "orders-api" and alerts[0]["state"] == "active"
    eng.evaluate(now + 1)  # no duplicate
    assert len(db.query("SELECT * FROM alerts WHERE method='burn_rate'")) == 1


def test_engine_window_excludes_old_and_clears_alert():
    db, eng = _engine()
    now = 10_000.0
    db.insert_metric_sample(now - 7200, "gateway", "health_ok", 0.0)  # outside window
    db.insert_metric_sample(now - 10, "gateway", "health_ok", 0.0)
    assert eng.evaluate(now)[0]["samples"] == 1
    assert db.query("SELECT state FROM alerts")[0]["state"] == "active"
    later = now + 4000  # bad sample leaves the window
    db.insert_metric_sample(later - 1, "gateway", "health_ok", 1.0)
    eng.evaluate(later)
    assert db.query("SELECT state FROM alerts")[0]["state"] == "cleared"


def test_resilience_trend_kept_to_last_n():
    db = Database(":memory:")
    eng = slo.SloEngine(db, Settings(), trend_length=3)
    for i in range(5):
        out = eng.resilience(now=1000.0 + i)
    assert len(out["trend"]) == 3 and [t["ts"] for t in out["trend"]] == [1002.0, 1003.0, 1004.0]
    assert out["trend"] == eng.trend()
    assert 0 <= out["score"] <= 100


def test_resilience_uses_incident_stats():
    db = Database(":memory:")
    eng = slo.SloEngine(db, Settings(manual_baseline_seconds=100), window_seconds=3600)
    db.insert("incidents", {"state": "resolved", "created_ts": 0.0, "resolved_ts": 25.0,
                            "ttr_seconds": 25.0, "type": "active"})
    db.insert("alerts", {"service": "s", "metric": "cpu", "method": "predictive", "state": "cleared",
                         "first_ts": 0.0, "last_ts": 0.0})
    out = eng.resilience(now=100.0)
    assert out["mean_time_to_recovery"] == 25.0 and out["autonomy"] == 1.0 and out["proactive"] == 1.0
    assert out["score"] == round(100 * (0.35 + 0.25 * 0.75 + 0.25 + 0.15))


def _by_slo(results):
    return {r["slo"]: r for r in results}


def test_burn_rate_alert_clears_when_the_short_window_is_good():
    # Live-server regression: a burn-rate alert stayed active for about 85 minutes after the
    # faults had been repaired, because the 1 h window still held the bad samples.
    db, eng = _engine()
    now = 10_000.0
    for i in range(60):  # 60 slow samples 30 to 20 min ago, then 20 min of good samples
        db.insert_metric_sample(now - 1800 + i * 10, "gateway", "p95_latency_ms", 900.0)
    for i in range(120):
        db.insert_metric_sample(now - 1200 + i * 10, "gateway", "p95_latency_ms", 20.0)
    lat = _by_slo(eng.evaluate(now - 1100))["latency"]  # right after the slow period: both windows burn
    assert lat["alerting"] and lat["short_burn_rate"] > 2
    assert db.query("SELECT state FROM alerts")[0]["state"] == "active"
    lat = _by_slo(eng.evaluate(now))["latency"]
    assert lat["burn_rate"] > 2          # the long window still remembers the slow samples
    assert lat["short_burn_rate"] == 0   # the last 5 minutes are fine
    assert not lat["alerting"]
    assert lat["error_budget_remaining_pct"] == 0.0 and lat["error_budget_status"] == "exhausted"
    assert db.query("SELECT state FROM alerts")[0]["state"] == "cleared"


def test_budget_status_and_per_service_reliability():
    assert slo.budget_status(0.0) == "exhausted"
    assert slo.budget_status(24.9) == "low" and slo.budget_status(25.0) == "ok"
    db, eng = _engine()
    now = 10_000.0
    for i in range(200):  # 3 bad of 200 availability samples, 1 allowed -> budget gone
        db.insert_metric_sample(now - 1000 + i, "redis", "health_ok", 0.0 if i < 3 else 1.0)
        db.insert_metric_sample(now - 1000 + i, "orders-api", "health_ok", 1.0)
    rel = eng.reliability(eng.evaluate(now, raise_alerts=False))
    assert rel["redis"]["error_budget_status"] == "exhausted"
    assert rel["redis"]["burning"] is False   # recent window is clean
    assert rel["orders-api"] == {"error_budget_remaining_pct": 100.0, "error_budget_status": "ok",
                                 "burning": False}
