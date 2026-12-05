import signal
import time

import pytest
from fastapi.testclient import TestClient

from app.main import create_app


def as_client(app, host):
    """Wrap an ASGI app so requests appear to come from host."""

    async def asgi(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, "client": (host, 5000)}
        await app(scope, receive, send)

    return asgi


class FakeStore:
    def __init__(self, down=False):
        self.rows, self.down = [], down

    async def list_orders(self, limit):
        if self.down:
            raise ConnectionError("pg down")
        return self.rows[:limit]

    async def get_order(self, order_id):
        if self.down:
            raise ConnectionError("pg down")
        return next((r for r in self.rows if r["id"] == order_id), None)

    async def create_order(self, item, quantity):
        if self.down:
            raise ConnectionError("pg down")
        row = {"id": len(self.rows) + 1, "item": item, "quantity": quantity, "created_at": "now"}
        self.rows.append(row)
        return row

    async def ping(self):
        if self.down:
            raise ConnectionError("pg down")
        return True


class FakeCache:
    def __init__(self, down=False):
        self.down, self.n = down, 0

    async def incr(self, key):
        if self.down:
            raise ConnectionError("redis down")
        self.n += 1
        return self.n

    async def ping(self):
        if self.down:
            raise ConnectionError("redis down")
        return True


def client(store=None, cache=None, **kw):
    app = create_app(store or FakeStore(), cache or FakeCache(), **kw)
    return TestClient(as_client(app, "127.0.0.1")), app


def test_health_and_create_list():
    c, _ = client()
    assert c.get("/health").json()["status"] == "ok"
    assert c.post("/orders", json={"item": "a", "quantity": 2}).status_code == 201
    body = c.get("/orders").json()
    assert body["orders"][0]["item"] == "a" and body["cache"] == "up"
    assert c.get("/orders/1").status_code == 200
    assert c.get("/orders/99").status_code == 404
    assert c.post("/orders", json={"item": ""}).status_code == 422


def test_metrics_counts_and_errors():
    c, _ = client(store=FakeStore(down=True))
    for _ in range(5):
        assert c.get("/orders").status_code == 503
    m = c.get("/metrics").json()
    assert m["request_count"] == 5 and m["error_count"] == 5
    assert m["request_rate"] > 0 and m["p95_latency_ms"] >= 0


def test_db_down_gives_503_and_redis_down_degrades():
    c, _ = client(store=FakeStore(down=True))
    r = c.get("/orders")
    assert r.status_code == 503 and r.json()["error"] == "database_unavailable"
    c, _ = client(cache=FakeCache(down=True))
    r = c.get("/orders")
    assert r.status_code == 200 and r.json()["cache"] == "down"
    assert c.get("/ready").status_code == 503


def test_faulty_mode_returns_500s():
    c, _ = client(faulty=True, faulty_rate=1.0)
    assert all(c.get("/orders").status_code == 500 for _ in range(5))
    assert c.get("/health").status_code == 200
    assert c.get("/metrics").json()["error_count"] == 5


def test_faulty_env(monkeypatch):
    monkeypatch.setenv("FAULTY", "1")
    monkeypatch.setenv("FAULTY_ERROR_RATE", "1")
    c, _ = client()
    assert c.get("/orders").status_code == 500


def test_fault_latency_clear_and_crash():
    c, app = client()
    assert c.post("/_fault", json={"type": "latency", "ms": 250}).json()["active"]["latency_ms"] == 250
    c.post("/orders", json={"item": "x"})
    assert c.get("/metrics").json()["p95_latency_ms"] >= 240
    assert c.post("/_fault", json={"type": "clear"}).json()["active"]["latency_ms"] == 0
    called = []
    app.state.faults.exit_fn = lambda: called.append(1)
    assert c.post("/_fault", json={"type": "crash"}).status_code == 200
    import time
    time.sleep(0.5)
    assert called == [1]


def test_fault_memory_and_validation():
    c, _ = client()
    assert c.post("/_fault", json={"type": "memory_hog", "mb": 8}).json()["active"]["memory_hog_mb"] == 8
    assert c.post("/_fault", json={"type": "clear"}).json()["active"]["memory_hog_mb"] == 0
    assert c.post("/_fault", json={"type": "bogus"}).status_code == 400
    assert c.post("/_fault", json={"type": "memory_hog", "mb": 999999}).status_code == 400


@pytest.mark.skipif(not hasattr(signal, "SIGKILL"), reason="POSIX fork semantics")
def test_clear_stops_hog_even_when_parent_ignores_sigterm():
    # Live bug: uvicorn's SIGTERM handler is inherited by forked burners, so terminate() was a
    # no-op and the hog kept the CPU at 100 % after a reported "clear".
    from app.common import FaultState
    previous = signal.signal(signal.SIGTERM, lambda *_: None)
    try:
        st = FaultState()
        st.cpu_hog(1, 30)
        procs = list(st._procs)
        time.sleep(0.3)
        st.clear()
        assert all(not p.is_alive() for p in procs)
        assert st.active()["cpu_hog"] == 0
    finally:
        signal.signal(signal.SIGTERM, previous)


def test_fault_cpu_hog_starts_and_stops():
    c, _ = client()
    assert c.post("/_fault", json={"type": "cpu_hog", "workers": 1, "duration_seconds": 30}).json()["active"]["cpu_hog"] == 1
    assert c.post("/_fault", json={"type": "clear"}).json()["active"]["cpu_hog"] == 0


def test_fault_is_internal_only():
    app = create_app(FakeStore(), FakeCache())
    external = TestClient(as_client(app, "8.8.8.8"))
    assert external.post("/_fault", json={"type": "clear"}).status_code == 403
    internal = TestClient(as_client(app, "172.18.0.5"))
    assert internal.post("/_fault", json={"type": "clear"}).status_code == 200
    assert internal.post("/_fault", json={"type": "clear"}, headers={"X-Forwarded-For": "1.2.3.4"}).status_code == 403



def test_p95_window_is_shorter_than_verifier_stabilization():
    from app.common import LATENCY_WINDOW_S, MetricsRegistry

    assert LATENCY_WINDOW_S < 30.0
    reg = MetricsRegistry()
    reg.record(900.0, False, now=100.0)
    reg.record(10.0, False, now=125.0)
    assert reg.snapshot(now=126.0)["p95_latency_ms"] == 10.0
