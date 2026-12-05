"""Unit tests for the Detector (Requirements 2.1-2.10)."""
import random

from sentinel.db import Database
from sentinel.detector import Detector, DetectorCore
from sentinel.models import MetricSample


def S(ts, metric, value, service="orders-api"):
    return MetricSample(ts=float(ts), service=service, metric=metric, value=value)


def baseline(core, metric="p95_latency_ms", n=40, center=100.0, jitter=3.0, seed=1):
    rnd = random.Random(seed)
    events = []
    for i in range(n):
        events += core.process(S(i * 5, metric, center + rnd.uniform(-jitter, jitter)))
    return events


def kinds(events):
    return [e.kind for e in events]


def test_normal_jitter_produces_no_alert():
    core = DetectorCore()
    assert baseline(core, n=200) == []


def test_latency_spike_raises_one_alert_then_updates():
    core = DetectorCore()
    baseline(core)
    ev = []
    for i in range(3):
        ev += core.process(S(500 + i * 5, "p95_latency_ms", 900.0))
    # EWMA band breach raises on the first spike sample; later breaches update it
    assert kinds(ev)[0] == "raised" and kinds(ev).count("raised") == 1
    assert ev[0].alert.method in ("zscore", "ewma")
    more = core.process(S(520, "p95_latency_ms", 950.0))
    assert kinds(more) == ["updated"]
    assert len(core.active_alerts()) == 1


def test_zscore_needs_three_consecutive_breaches():
    core = DetectorCore(ewma_band=1e9)  # disable EWMA path
    baseline(core)
    assert core.process(S(500, "p95_latency_ms", 900.0)) == []
    assert core.process(S(505, "p95_latency_ms", 900.0)) == []
    assert core.process(S(510, "p95_latency_ms", 100.0)) == []  # streak broken
    assert core.process(S(515, "p95_latency_ms", 900.0)) == []


def test_no_statistical_alert_under_30_samples():
    core = DetectorCore()
    ev = baseline(core, n=29)
    ev += core.process(S(400, "p95_latency_ms", 5000.0))
    assert ev == []


def test_zero_variance_series_does_not_divide_by_zero_or_flap():
    core = DetectorCore()
    for i in range(40):
        assert core.process(S(i, "request_rate", 50.0)) == []
    assert core.process(S(41, "request_rate", 50.5)) == []


def test_rule_container_down_and_clear_after_five():
    core = DetectorCore()
    ev = core.process(S(0, "container_up", 0.0))
    assert kinds(ev) == ["raised"] and ev[0].alert.method == "rule"
    out = []
    for i in range(1, 6):
        out += core.process(S(i * 5, "container_up", 1.0))
    assert kinds(out) == ["cleared"]
    assert out[0].alert.state == "cleared"
    assert core.active_alerts() == []


def test_not_cleared_before_five_in_threshold_samples():
    core = DetectorCore()
    core.process(S(0, "container_up", 0.0))
    out = []
    for i in range(1, 5):
        out += core.process(S(i * 5, "container_up", 1.0))
    assert out == [] and len(core.active_alerts()) == 1


def test_health_requires_three_consecutive_failures():
    core = DetectorCore()
    assert core.process(S(0, "health_ok", 0.0)) == []
    assert core.process(S(5, "health_ok", 0.0)) == []
    assert core.process(S(10, "health_ok", 1.0)) == []
    for t in (15, 20):
        assert core.process(S(t, "health_ok", 0.0)) == []
    assert kinds(core.process(S(25, "health_ok", 0.0))) == ["raised"]


def test_error_rate_and_memory_rules():
    core = DetectorCore()
    assert kinds(core.process(S(0, "error_rate", 0.2))) == ["raised"]
    assert kinds(core.process(S(0, "memory_percent", 95.0))) == ["raised"]
    assert core.process(S(1, "error_rate", 0.05, "gateway")) == []


def test_cpu_must_be_sustained_30s():
    core = DetectorCore()
    assert core.process(S(0, "cpu_percent", 95.0)) == []
    assert core.process(S(25, "cpu_percent", 95.0)) == []
    assert kinds(core.process(S(30, "cpu_percent", 95.0))) == ["raised"]
    core2 = DetectorCore()
    core2.process(S(0, "cpu_percent", 95.0))
    core2.process(S(10, "cpu_percent", 50.0))  # resets the timer
    assert core2.process(S(35, "cpu_percent", 95.0)) == []


def test_non_stat_metric_not_zscored():
    core = DetectorCore()
    for i in range(40):
        core.process(S(i, "net_rx_bytes", 1000.0))
    assert core.process(S(50, "net_rx_bytes", 10**9)) == []


def test_is_within_threshold():
    core = DetectorCore()
    baseline(core)
    assert core.is_within_threshold("orders-api", "p95_latency_ms", 101.0)
    assert not core.is_within_threshold("orders-api", "p95_latency_ms", 900.0)
    assert not core.is_within_threshold("x", "container_up", 0.0)
    assert core.is_within_threshold("x", "container_up", 1.0)


def test_db_persists_updates_and_clears():
    db = Database(":memory:")
    det = Detector(db)
    ev = det.evaluate([S(0, "container_up", 0.0)])
    assert kinds(ev) == ["raised"]
    rows = db.query("SELECT * FROM alerts")
    assert len(rows) == 1 and rows[0]["state"] == "active" and rows[0]["method"] == "rule"
    det.evaluate([S(5, "container_up", 0.0)])
    assert len(db.query("SELECT * FROM alerts")) == 1
    det.evaluate([S(10 + i, "container_up", 1.0) for i in range(5)])
    row = db.query("SELECT * FROM alerts")[0]
    assert row["state"] == "cleared"
    db.close()


def test_small_absolute_cpu_jitter_is_not_an_anomaly():
    # Live-server regression: CPU around 8-9 % with std ~1 jumped to 13.8 %. That is a large
    # relative move but not an incident; it used to raise an EWMA alert and scale orders-api.
    core = DetectorCore()
    assert baseline(core, metric="cpu_percent", n=60, center=8.8, jitter=1.0) == []
    for i in range(5):
        assert core.process(S(400 + i * 5, "cpu_percent", 13.8)) == []
    assert core.is_within_threshold("orders-api", "cpu_percent", 13.8)


def test_large_cpu_jump_still_raises_statistical_alert():
    core = DetectorCore()
    baseline(core, metric="cpu_percent", n=60, center=8.8, jitter=1.0)
    ev = core.process(S(400, "cpu_percent", 85.0))  # below the 90 % rule, well over the floor
    assert kinds(ev) == ["raised"] and ev[0].alert.method in ("zscore", "ewma")
