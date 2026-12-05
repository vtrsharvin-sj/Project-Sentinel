"""gateway: public entry point that proxies /api/* to orders-api."""
from __future__ import annotations

import os
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from .common import FaultState, MetricsRegistry, install

HOP_HEADERS = {"host", "content-length", "connection", "transfer-encoding", "x-forwarded-for"}


def create_app(upstream: str | None = None,
               transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    upstream = (upstream or os.getenv("ORDERS_API_URL", "http://orders-api:8000")).rstrip("/")
    timeout = float(os.getenv("UPSTREAM_TIMEOUT", "5"))

    client = httpx.AsyncClient(timeout=timeout, transport=transport)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield
        await client.aclose()

    app = FastAPI(title="gateway", lifespan=lifespan)
    registry, state = MetricsRegistry(), FaultState()
    app.state.registry, app.state.faults = registry, state
    install(app, "gateway", registry, state)

    # Only /api/* is proxied, so /_fault of orders-api is never reachable via gateway.
    @app.api_route("/api/{path:path}", methods=["GET", "POST"])
    async def proxy(path: str, request: Request):
        if path.startswith("_") or path in ("health", "metrics"):
            return JSONResponse({"error": "not_found"}, status_code=404)
        headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_HEADERS}
        try:
            resp = await client.request(
                request.method, f"{upstream}/{path}", params=request.query_params,
                content=await request.body(), headers=headers)
        except httpx.TimeoutException:
            return JSONResponse({"error": "upstream_timeout"}, status_code=504)
        except httpx.HTTPError:
            return JSONResponse({"error": "upstream_unavailable"}, status_code=502)
        return Response(content=resp.content, status_code=resp.status_code,
                        media_type=resp.headers.get("content-type"))

    return app


def get_app() -> FastAPI:
    return create_app()
