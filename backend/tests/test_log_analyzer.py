import pytest

from sentinel.db import Database
from sentinel.log_analyzer import LogAnalyzer, normalize

W = 30.0


@pytest.fixture
def db():
    d = Database(":memory:")
    yield d
    d.close()


def test_normalize_replaces_variable_tokens():
    a = normalize("2024-05-01T10:00:01Z user 42 from 10.0.0.5:8080 req 3f2504e0-4f89-11d3-9a0c-0305e82c3301 id deadbeef12")
    b = normalize("2024-06-02T11:30:09Z user 7 from 192.168.1.9:99 req 123e4567-e89b-12d3-a456-426614174000 id cafebabe99")
    assert a == b
    assert "<TS>" in a and "<IP>" in a and "<UUID>" in a and "<HEX>" in a and "<NUM>" in a


def test_normalize_ipv6_and_quoted_path():
    a = normalize('conn from 2001:db8::1 opened "/var/data/x1.log"')
    b = normalize('conn from fe80::abcd:1234 opened "/tmp/y2.log"')
    assert a == b


def test_normalize_idempotent_and_distinct_text():
    line = "GET /orders/17 took 250ms 'abc-1' at 12:00:01"
    once = normalize(line)
    assert normalize(once) == once
    assert normalize("connection refused") != normalize("connection accepted")


def _add(db, ts, service, msg, sev="info"):
    db.insert_log_line(ts, service, sev, msg)


def test_new_template_after_warmup_only(db):
    la = LogAnalyzer(db, None, window_seconds=W, warmup_seconds=60)
    for i in range(10):
        _add(db, i * 10.0, "api", f"request {i} ok")
    _add(db, 5.0, "api", "early oddity 5")  # inside warm-up: no alert
    _add(db, 200.0, "api", "disk quota exceeded for 77")
    alerts = la.process(now=300.0)
    assert [a.template for a in alerts] == ["disk quota exceeded for <NUM>"]
    a = alerts[0]
    assert a.kind == "new" and a.service == "api" and a.example == "disk quota exceeded for 77"
    # not re-raised
    _add(db, 310.0, "api", "disk quota exceeded for 78")
    assert la.process(now=400.0) == []


def test_surge_detected_with_std_floor(db):
    la = LogAnalyzer(db, None, window_seconds=W, warmup_seconds=60, min_baseline_windows=5)
    for w in range(10):  # steady 2 per window
        for k in range(2):
            _add(db, w * W + k, "api", f"tick {w}")
    for k in range(30):  # surge in window 10
        _add(db, 10 * W + k * 0.5, "api", f"tick {k}")
    alerts = la.process(now=11 * W + 1)
    assert len(alerts) == 1
    a = alerts[0]
    assert a.kind == "surge" and a.observed == 30 and a.baseline == pytest.approx(2.0)
    assert a.zscore > 3


def test_steady_rate_no_alert(db):
    la = LogAnalyzer(db, None, window_seconds=W, warmup_seconds=60)
    for w in range(15):
        for k in range(3):
            _add(db, w * W + k, "api", f"tick {w}")
    assert la.process(now=15 * W + 1) == []


def test_log_error_rate_metric(db):
    la = LogAnalyzer(db, None, window_seconds=W)
    _add(db, 1.0, "api", "ok 1")
    _add(db, 2.0, "api", "Traceback (most recent call last)")
    _add(db, 3.0, "api", "connection refused by 10.0.0.1")
    _add(db, 4.0, "api", "boom", sev="error")
    _add(db, 5.0, "db", "all good")
    la.process(now=W + 1)
    rows = db.query_metric_samples(metric="log_error_rate")
    by = {r["service"]: r["value"] for r in rows}
    assert by["api"] == pytest.approx(3 / W)
    assert by["db"] == 0.0


def test_top_templates_by_count_and_growth(db):
    la = LogAnalyzer(db, None, window_seconds=W)
    for i in range(8):
        _add(db, i, "api", f"steady {i}")
    for i in range(8):
        _add(db, 50 + i, "api", f"steady {i}")
    for i in range(5):
        _add(db, 55 + i, "api", f"burst {i}")
    _add(db, 20, "other", "elsewhere 1")
    top = la.top_templates("api", 0, 60, by="count", limit=5)
    assert top[0]["template"] == "steady <NUM>" and top[0]["count"] == 16
    assert all(t["service"] == "api" for t in top)
    grow = la.top_templates("api", 0, 60, by="growth")
    assert grow[0]["template"] == "burst <NUM>"
    with pytest.raises(ValueError):
        la.top_templates("api", 0, 60, by="nope")
