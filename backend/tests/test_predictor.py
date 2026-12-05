import random

import pytest

from sentinel.config import Settings
from sentinel.db import Database
from sentinel.predictor import Predictor, time_to_limit

NOW = 10_000.0


def series(n, start, step, noise=0.0, seed=1):
    rnd = random.Random(seed)
    ts = [NOW - (n - 1 - i) for i in range(n)]
    vs = [start + step * i + rnd.uniform(-noise, noise) for i in range(n)]
    return ts, vs


def test_linear_ramp_eta():
    ts, vs = series(60, 40.0, 0.5)  # ends at 69.5, +0.5/s
    slope, eta = time_to_limit(ts, vs, 100)
    assert slope == pytest.approx(0.5)
    assert eta == pytest.approx((100 - 69.5) / 0.5)


def test_flat_and_falling_have_no_eta():
    assert time_to_limit(*series(60, 50.0, 0.0), 100)[1] is None
    slope, eta = time_to_limit(*series(60, 90.0, -0.2), 100)
    assert slope < 0 and eta is None


def test_noisy_ramp_close_to_truth():
    slope, eta = time_to_limit(*series(60, 40.0, 0.5, noise=1.0), 100)
    assert slope == pytest.approx(0.5, abs=0.05)
    assert eta is not None and eta == pytest.approx(61, abs=10)


def test_insufficient_points():
    assert time_to_limit([1.0], [5.0], 100) == (0.0, None)


def make(samples, **kw):
    db = Database(":memory:")
    for metric, (ts, vs) in samples.items():
        db.insert_metric_samples([(t, "orders-api", metric, v) for t, v in zip(ts, vs)])
    return db, Predictor(db, Settings(**kw))


def test_predictor_raises_updates_and_clears():
    db, p = make({"cpu_percent": series(60, 40.0, 0.5)})
    out = p.evaluate(now=NOW)
    assert len(out) == 1
    preds = p.list_predictions()
    assert len(preds) == 1 and preds[0]["type"] == "predicted"
    assert preds[0]["eta_seconds"] == pytest.approx(61.0)
    row = db.query("SELECT * FROM alerts")[0]
    assert row["method"] == "prediction" and row["state"] == "active"

    p.evaluate(now=NOW + 5)  # updated, not duplicated
    assert len(db.query("SELECT * FROM alerts")) == 1
    assert db.query("SELECT last_ts FROM alerts")[0]["last_ts"] == NOW + 5

    # trend ends: flat samples fill the window
    db.insert_metric_samples([(NOW + 1 + i, "orders-api", "cpu_percent", 50.0) for i in range(60)])
    assert p.evaluate(now=NOW + 100) == []
    assert p.list_predictions() == []
    assert db.query("SELECT state FROM alerts")[0]["state"] == "cleared"


def test_no_alert_for_flat_falling_or_distant_limit():
    _, p = make({"cpu_percent": series(60, 50.0, 0.0), "memory_percent": series(60, 90.0, -0.1)})
    assert p.evaluate(now=NOW) == []
    _, p = make({"cpu_percent": series(60, 10.0, 0.01)})  # eta ~ 9000s > 600s
    assert p.evaluate(now=NOW) == []


def test_insufficient_history_no_alert():
    _, p = make({"cpu_percent": series(59, 40.0, 1.0)})
    assert p.evaluate(now=NOW) == []
