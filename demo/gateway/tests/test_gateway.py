import httpx
from fastapi.testclient import TestClient

from app.main import create_app


def as_client(app, host):
    """Wrap an ASGI app so requests appear to come from host."""

    async def asgi(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, "client": (host, 5000)}
        await app(scope, receive, send)

    return asgi


def make(handler):
    app = create_app("http://orders-api:8000", httpx.MockTransport(handler))
    return TestClient(as_client(app, "127.0.0.1")), app


def test_proxies_get_and_post():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, req.url.query))
        return httpx.Response(201 if req.method == "POST" else 200, json={"ok": True})

    c, _ = make(handler)
    assert c.get("/api/orders?limit=5").status_code == 200
    assert c.post("/api/orders", json={"item": "a"}).status_code == 201
    assert seen[0] == ("GET", "/orders", b"limit=5")
    assert seen[1][1] == "/orders"


def test_passes_through_upstream_500():
    c, _ = make(lambda r: httpx.Response(500, json={"error": "faulty_deployment"}))
    r = c.get("/api/orders")
    assert r.status_code == 500 and r.json()["error"] == "faulty_deployment"
    m = c.get("/metrics").json()
    assert m["request_count"] == 1 and m["error_count"] == 1


def test_upstream_down_and_timeout():
    def down(req):
        raise httpx.ConnectError("refused")

    def slow(req):
        raise httpx.ReadTimeout("slow")

    assert make(down)[0].get("/api/orders").status_code == 502
    assert make(slow)[0].get("/api/orders").status_code == 504


def test_does_not_proxy_internal_paths_and_health_ok():
    c, _ = make(lambda r: httpx.Response(200, json={}))
    assert c.get("/api/_fault").status_code == 404
    assert c.get("/health").json()["status"] == "ok"


def test_fault_hooks_present():
    c, _ = make(lambda r: httpx.Response(200, json={}))
    assert c.post("/_fault", json={"type": "latency", "ms": 10}).status_code == 200
    assert c.post("/_fault", json={"type": "clear"}).status_code == 200



def test_p95_forgets_slow_requests_before_verification_window():
    # Live-server regression: 5 s timeouts during a CPU hog kept gateway p95 at 5002 ms for
    # 60 s, so the Verifier (30 s after the fix) saw a recovered system as still failing.
    from app.common import MetricsRegistry

    reg = MetricsRegistry()
    for i in range(100):
        reg.record(5000.0, False, now=1000.0 + i * 0.05)
    for i in range(100):
        reg.record(8.0, False, now=1010.0 + i * 0.2)
    assert reg.snapshot(now=1005.0)["p95_latency_ms"] == 5000.0
    assert reg.snapshot(now=1030.0)["p95_latency_ms"] == 8.0
