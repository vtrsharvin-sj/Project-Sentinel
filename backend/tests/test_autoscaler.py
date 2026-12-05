from hypothesis import given, settings as hsettings, strategies as st

from sentinel.autoscaler import NONE, SCALE_DOWN, SCALE_UP, Autoscaler, decide_scale
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.graph import DependencyGraph, Node

S = Settings(scale_up_cpu=70, scale_down_cpu=20, scale_sustain_seconds=60, min_replicas=1, max_replicas=3)


def series(cpu, rate=0.0, n=13, step=5.0):
    return [(i * step, cpu, rate) for i in range(n)]  # spans 60s


def test_sustained_high_cpu_scales_up():
    d = decide_scale(series(90), 1, S)
    assert d.action == SCALE_UP and d.target_replicas == 2


def test_high_request_rate_scales_up():
    assert decide_scale(series(10, rate=500), 1, S).action == SCALE_UP


def test_short_history_or_dip_does_not_scale():
    assert decide_scale(series(90, n=5), 1, S).action == NONE
    r = series(90)
    r[6] = (30.0, 10.0, 0.0)
    assert decide_scale(r, 1, S).action == NONE


def test_sustained_low_scales_down_but_not_below_min():
    assert decide_scale(series(5), 3, S).action == SCALE_DOWN
    assert decide_scale(series(5), 1, S).action == NONE


def test_low_cpu_but_busy_does_not_scale_down():
    assert decide_scale(series(5, rate=50), 2, S).action == NONE


def test_no_scale_up_above_max():
    assert decide_scale(series(95), 3, S).action == NONE


@hsettings(max_examples=100, deadline=None)
@given(
    cur=st.integers(1, 3),
    vals=st.lists(st.tuples(st.floats(0, 100), st.floats(0, 300)), min_size=0, max_size=30),
    step=st.floats(1, 20),
)
def test_property_bounds_and_sustain(cur, vals, step):
    """**Validates: Requirements 18.1, 18.2, 18.3**"""
    readings = [(i * step, c, r) for i, (c, r) in enumerate(vals)]
    d = decide_scale(readings, cur, S)
    if d.action != NONE:
        assert S.min_replicas <= d.target_replicas <= S.max_replicas
        assert readings and readings[-1][0] - readings[0][0] >= S.scale_sustain_seconds
        window = [x for x in readings if x[0] >= readings[-1][0] - S.scale_sustain_seconds]
        if d.action == SCALE_UP:
            assert all(c > 70 or r > 100 for _, c, r in window)
        else:
            assert all(c < 20 and r < 5 for _, c, r in window)


def _graph():
    return DependencyGraph([Node("api", 0.8, True), Node("db", 0.9, False)], [("api", "db")])


def _fill(db, service, cpu, rate, now=1000.0, span=80, step=5):
    for t in range(0, span + 1, step):
        ts = now - span + t
        db.insert_metric_sample(ts, service, "cpu_percent", cpu)
        db.insert_metric_sample(ts, service, "request_rate", rate)


def test_autoscaler_emits_action_dicts_for_scalable_only():
    db = Database(":memory:")
    _fill(db, "api", 95, 10)
    _fill(db, "db", 95, 10)
    acts = Autoscaler(db, S, _graph()).evaluate(now=1000.0)
    assert len(acts) == 1
    a = acts[0]
    assert a["type"] == "scale" and a["target"] == "api" and a["params"]["replicas"] == 2
    assert a["dry_run"] is False


def test_autoscaler_scales_down_and_idle_no_action():
    db = Database(":memory:")
    _fill(db, "api", 5, 0)
    scaler = Autoscaler(db, S, _graph())
    assert scaler.evaluate(now=1000.0) == []  # already at min
    scaler.set_replicas("api", 3)
    acts = scaler.evaluate(now=1000.0)
    assert acts[0]["direction"] == SCALE_DOWN and acts[0]["params"]["replicas"] == 2
