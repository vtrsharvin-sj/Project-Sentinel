"""orders-api: small orders service backed by postgres and redis."""
from __future__ import annotations

import os
import random
from typing import Any, Protocol

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .common import FaultState, MetricsRegistry, install


class OrderIn(BaseModel):
    item: str = Field(min_length=1, max_length=100)
    quantity: int = Field(default=1, ge=1, le=1000)


class OrderStore(Protocol):
    async def list_orders(self, limit: int) -> list[dict[str, Any]]: ...
    async def get_order(self, order_id: int) -> dict[str, Any] | None: ...
    async def create_order(self, item: str, quantity: int) -> dict[str, Any]: ...
    async def ping(self) -> bool: ...


class Cache(Protocol):
    async def incr(self, key: str) -> int: ...
    async def ping(self) -> bool: ...


class PgStore:
    """postgres access via psycopg 3, one short-lived connection per call."""

    def __init__(self, dsn: str) -> None:
        self.dsn = dsn

    async def _conn(self):
        import psycopg
        from psycopg.rows import dict_row

        return await psycopg.AsyncConnection.connect(
            self.dsn, connect_timeout=2, row_factory=dict_row
        )

    async def list_orders(self, limit: int) -> list[dict[str, Any]]:
        async with await self._conn() as conn:
            cur = await conn.execute(
                "SELECT id, item, quantity, created_at::text AS created_at "
                "FROM orders ORDER BY id DESC LIMIT %s", (limit,))
            return await cur.fetchall()

    async def get_order(self, order_id: int) -> dict[str, Any] | None:
        async with await self._conn() as conn:
            cur = await conn.execute(
                "SELECT id, item, quantity, created_at::text AS created_at "
                "FROM orders WHERE id = %s", (order_id,))
            return await cur.fetchone()

    async def create_order(self, item: str, quantity: int) -> dict[str, Any]:
        async with await self._conn() as conn:
            cur = await conn.execute(
                "INSERT INTO orders (item, quantity) VALUES (%s, %s) "
                "RETURNING id, item, quantity, created_at::text AS created_at",
                (item, quantity))
            row = await cur.fetchone()
            await conn.commit()
            return row

    async def ping(self) -> bool:
        async with await self._conn() as conn:
            await conn.execute("SELECT 1")
        return True


class RedisCache:
    def __init__(self, url: str) -> None:
        import redis.asyncio as aioredis

        self.client = aioredis.from_url(
            url, socket_connect_timeout=1, socket_timeout=1, decode_responses=True)

    async def incr(self, key: str) -> int:
        return int(await self.client.incr(key))

    async def ping(self) -> bool:
        return bool(await self.client.ping())


def create_app(store: OrderStore | None = None, cache: Cache | None = None,
               faulty: bool | None = None, faulty_rate: float | None = None) -> FastAPI:
    if faulty is None:
        faulty = os.getenv("FAULTY", "0").lower() in ("1", "true", "yes")
    if faulty_rate is None:
        faulty_rate = float(os.getenv("FAULTY_ERROR_RATE", "0.8"))
    store = store or PgStore(os.getenv(
        "DATABASE_URL", "postgresql://orders:orders@postgres:5432/orders"))
    cache = cache or RedisCache(os.getenv("REDIS_URL", "redis://redis:6379/0"))

    app = FastAPI(title="orders-api")
    registry, state = MetricsRegistry(), FaultState()
    app.state.registry, app.state.faults = registry, state
    install(app, "orders-api", registry, state)

    def db_down() -> JSONResponse:
        return JSONResponse({"error": "database_unavailable"}, status_code=503)

    def bad_deploy() -> JSONResponse | None:
        if faulty and random.random() < faulty_rate:
            return JSONResponse({"error": "faulty_deployment"}, status_code=500)
        return None

    async def bump_counter() -> bool:
        """Best-effort redis hit counter; returns False when redis is down."""
        try:
            await cache.incr("orders:hits")
            return True
        except Exception:
            return False

    @app.get("/ready")
    async def ready() -> JSONResponse:
        status: dict[str, str] = {}
        for name, dep in (("postgres", store), ("redis", cache)):
            try:
                await dep.ping()
                status[name] = "up"
            except Exception:
                status[name] = "down"
        ok = all(v == "up" for v in status.values())
        return JSONResponse({"status": "ok" if ok else "degraded", **status},
                            status_code=200 if ok else 503)

    @app.get("/orders")
    async def list_orders(limit: int = 20):
        if (err := bad_deploy()) is not None:
            return err
        cached = await bump_counter()
        try:
            orders = await store.list_orders(max(1, min(limit, 100)))
        except Exception:
            return db_down()
        return {"orders": orders, "cache": "up" if cached else "down"}

    @app.get("/orders/{order_id}")
    async def get_order(order_id: int):
        if (err := bad_deploy()) is not None:
            return err
        await bump_counter()
        try:
            order = await store.get_order(order_id)
        except Exception:
            return db_down()
        if order is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return order

    @app.post("/orders", status_code=201)
    async def create_order(body: OrderIn):
        if (err := bad_deploy()) is not None:
            return err
        await bump_counter()
        try:
            return await store.create_order(body.item, body.quantity)
        except Exception:
            return db_down()

    return app


def get_app() -> FastAPI:
    return create_app()
