"""Shared helpers for the demo services: request metrics and fault hooks.

This file is intentionally identical in gateway/app and orders-api/app so each
service image is self-contained (build context = the service directory).
"""
from __future__ import annotations

import asyncio
import ipaddress
import multiprocessing
import os
import signal
import threading
import time
from collections import deque
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

RATE_WINDOW_S = 10.0
# Shorter than the Verifier's 30 s stabilization wait, so p95 read at verification time only
# covers requests made after the recovery action (with 60 s a fixed incident failed verify).
LATENCY_WINDOW_S = 20.0
UNTRACKED_PATHS = {"/health", "/metrics", "/ready"}


class MetricsRegistry:
    """Request counters plus a sliding window for rate and p95 latency."""

    def __init__(self) -> None:
        self.request_count = 0
        self.error_count = 0
        self._window: deque[tuple[float, float, bool]] = deque(maxlen=20000)
        self._lock = threading.Lock()

    def record(self, latency_ms: float, is_error: bool, now: float | None = None) -> None:
        now = time.time() if now is None else now
        with self._lock:
            self.request_count += 1
            if is_error:
                self.error_count += 1
            self._window.append((now, latency_ms, is_error))

    def snapshot(self, now: float | None = None) -> dict[str, Any]:
        now = time.time() if now is None else now
        with self._lock:
            recent = [w for w in self._window if now - w[0] <= LATENCY_WINDOW_S]
            rate_n = sum(1 for w in recent if now - w[0] <= RATE_WINDOW_S)
            lats = sorted(w[1] for w in recent)
            p95 = lats[min(len(lats) - 1, int(0.95 * len(lats)))] if lats else 0.0
            return {
                "request_count": self.request_count,
                "error_count": self.error_count,
                "request_rate": round(rate_n / RATE_WINDOW_S, 3),
                "p95_latency_ms": round(p95, 2),
            }


def _burn(stop_at: float) -> None:  # runs in a child process
    # The child is forked from uvicorn and inherits its Python SIGTERM handler, which only sets
    # a "should exit" flag: terminate() would then never stop this loop. Restore the default.
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    while time.time() < stop_at:
        pass


class FaultState:
    """In-memory fault state. A container restart naturally clears it."""

    def __init__(self) -> None:
        self.latency_ms = 0
        self._procs: list[multiprocessing.Process] = []
        self._mem: list[bytearray] = []
        self._lock = threading.Lock()
        self.exit_fn = lambda: os._exit(1)  # replaced in tests

    def active(self) -> dict[str, Any]:
        self._procs = [p for p in self._procs if p.is_alive()]
        return {
            "cpu_hog": len(self._procs),
            "memory_hog_mb": sum(len(b) for b in self._mem) // (1024 * 1024),
            "latency_ms": self.latency_ms,
        }

    def cpu_hog(self, workers: int, duration_s: float) -> None:
        stop_at = time.time() + duration_s
        with self._lock:
            for _ in range(workers):
                p = multiprocessing.Process(target=_burn, args=(stop_at,), daemon=True)
                p.start()
                self._procs.append(p)

    def memory_hog(self, mb: int) -> None:
        chunk = bytearray(mb * 1024 * 1024)
        for i in range(0, len(chunk), 4096):  # touch pages so they are resident
            chunk[i] = 1
        with self._lock:
            self._mem.append(chunk)

    def crash(self, delay_s: float = 0.2) -> None:
        t = threading.Timer(delay_s, lambda: self.exit_fn())
        t.daemon = True
        t.start()

    def clear(self) -> None:
        with self._lock:
            for p in self._procs:
                if p.is_alive():
                    p.terminate()
            for p in self._procs:
                p.join(1.0)
                if p.is_alive():  # still running: do not report the hog as cleared
                    p.kill()
                    p.join(1.0)
            self._procs = []
            self._mem = []
            self.latency_ms = 0


def is_internal(host: str | None) -> bool:
    try:
        ip = ipaddress.ip_address(host or "")
    except ValueError:
        return False
    return ip.is_private or ip.is_loopback


FAULT_TYPES = ("cpu_hog", "memory_hog", "latency", "crash", "clear")


def build_fault_router(state: FaultState) -> APIRouter:
    router = APIRouter()

    @router.post("/_fault")
    async def fault(request: Request) -> dict[str, Any]:
        client = request.client.host if request.client else None
        # Reject non-private peers and anything that came through a proxy.
        if not is_internal(client) or "x-forwarded-for" in request.headers:
            raise HTTPException(status_code=403, detail="internal only")
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="invalid JSON body")
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="body must be an object")
        kind = body.get("type") or body.get("fault")
        if kind not in FAULT_TYPES:
            raise HTTPException(status_code=400, detail=f"type must be one of {list(FAULT_TYPES)}")
        try:
            if kind == "cpu_hog":
                state.cpu_hog(int(body.get("workers", os.cpu_count() or 1)),
                              float(body.get("duration_seconds", 600)))
            elif kind == "memory_hog":
                mb = int(body.get("mb", 200))
                if not 1 <= mb <= 4096:
                    raise ValueError("mb out of range")
                state.memory_hog(mb)
            elif kind == "latency":
                ms = int(body.get("ms", 500))
                if not 0 <= ms <= 60000:
                    raise ValueError("ms out of range")
                state.latency_ms = ms
            elif kind == "crash":
                state.crash()
            else:
                state.clear()
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"ok": True, "fault": kind, "active": state.active()}

    return router


def install(app: FastAPI, service: str, registry: MetricsRegistry, state: FaultState) -> None:
    """Add middleware (metrics + latency fault) and /health, /metrics, /_fault."""

    @app.middleware("http")
    async def track(request: Request, call_next):
        path = request.url.path
        if path in UNTRACKED_PATHS or path == "/_fault":
            return await call_next(request)
        start = time.perf_counter()
        if state.latency_ms:
            await asyncio.sleep(state.latency_ms / 1000)
        try:
            response = await call_next(request)
            status = response.status_code
        except Exception:
            registry.record((time.perf_counter() - start) * 1000, True)
            return JSONResponse({"error": "internal_error"}, status_code=500)
        registry.record((time.perf_counter() - start) * 1000, status >= 500)
        return response

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok", "service": service}

    @app.get("/metrics")
    async def metrics() -> dict[str, Any]:
        return {"service": service, **registry.snapshot(), "faults": state.active()}

    app.include_router(build_fault_router(state))
