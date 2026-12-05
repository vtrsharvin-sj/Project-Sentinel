"""load-generator: constant mixed traffic to the gateway with a runtime rate control endpoint."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import random
import time
from dataclasses import dataclass, field

import httpx

log = logging.getLogger("load-generator")

MAX_RATE = 1000.0
MIX = (("list", 0.60), ("get", 0.30), ("create", 0.10))
ITEMS = ("widget", "gadget", "gizmo", "doohickey", "sprocket")


def validate_rate(value: object) -> float:
    """Return a valid rate (0 pauses, up to MAX_RATE) or raise ValueError."""
    if isinstance(value, bool):
        raise ValueError("rate must be a number")
    try:
        rate = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        raise ValueError("rate must be a number") from None
    if rate != rate or rate < 0 or rate > MAX_RATE:
        raise ValueError(f"rate must be between 0 and {MAX_RATE:g}")
    return rate


class RateScheduler:
    """Computes send times for a rate that can change at any moment.

    Uses absolute deadlines so the average rate holds despite sleep jitter. After a long
    stall (more than 1 s behind) it resets instead of bursting to catch up.
    """

    def __init__(self, rate: float, now: float = 0.0) -> None:
        self.rate = validate_rate(rate)
        self._next = now

    def set_rate(self, rate: float, now: float) -> None:
        self.rate = validate_rate(rate)
        self._next = now

    def next_delay(self, now: float) -> float:
        """Seconds to wait before the next request; reserves that slot."""
        if self.rate <= 0:
            return 0.25  # paused: poll again shortly
        if now - self._next > 1.0:
            self._next = now
        delay = max(0.0, self._next - now)
        self._next += 1.0 / self.rate
        return delay


@dataclass
class Stats:
    sent: int = 0
    ok: int = 0
    client_err: int = 0
    server_err: int = 0
    failed: int = 0
    latency_sum: float = 0.0
    known_ids: list[int] = field(default_factory=list)

    def reset_window(self) -> None:
        self.sent = self.ok = self.client_err = self.server_err = self.failed = 0
        self.latency_sum = 0.0

    def summary(self, rate: float, window: float) -> str:
        done = self.ok + self.client_err + self.server_err
        avg = (self.latency_sum / done * 1000) if done else 0.0
        return (f"stats window={window:.0f}s target_rps={rate:g} sent={self.sent} "
                f"actual_rps={self.sent / window if window else 0:.1f} 2xx/3xx={self.ok} "
                f"4xx={self.client_err} 5xx={self.server_err} failed={self.failed} "
                f"avg_ms={avg:.1f}")


def pick_request(rng: random.Random, known_ids: list[int]) -> tuple[str, str, dict | None]:
    kind = rng.choices([k for k, _ in MIX], [w for _, w in MIX])[0]
    if kind == "get":
        oid = rng.choice(known_ids) if known_ids else rng.randint(1, 50)
        return "GET", f"/api/orders/{oid}", None
    if kind == "create":
        return "POST", "/api/orders", {"item": rng.choice(ITEMS), "quantity": rng.randint(1, 5)}
    return "GET", "/api/orders", None


async def send_one(client: httpx.AsyncClient, base: str, stats: Stats, rng: random.Random) -> None:
    method, path, body = pick_request(rng, stats.known_ids)
    stats.sent += 1
    start = time.monotonic()
    try:
        resp = await client.request(method, base + path, json=body)
    except Exception:  # never crash on network errors
        stats.failed += 1
        return
    stats.latency_sum += time.monotonic() - start
    if resp.status_code >= 500:
        stats.server_err += 1
    elif resp.status_code >= 400:
        stats.client_err += 1
    else:
        stats.ok += 1
        try:
            data = resp.json()
            if method == "POST" and isinstance(data, dict) and isinstance(data.get("id"), int):
                stats.known_ids.append(data["id"])
                del stats.known_ids[:-200]
            elif path == "/api/orders" and isinstance(data, dict):
                for o in data.get("orders", [])[:20]:
                    if isinstance(o, dict) and isinstance(o.get("id"), int) \
                            and o["id"] not in stats.known_ids:
                        stats.known_ids.append(o["id"])
                del stats.known_ids[:-200]
        except Exception:
            pass


async def handle_control(reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                         sched: RateScheduler) -> None:
    def reply(code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        reason = {200: "OK", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed"}[code]
        writer.write(f"HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\n"
                     f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)

    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        lines = head.decode("latin-1").split("\r\n")
        method, path, *_ = lines[0].split(" ")
        length = 0
        for line in lines[1:]:
            if line.lower().startswith("content-length:"):
                length = min(int(line.split(":", 1)[1].strip()), 4096)
        body = await asyncio.wait_for(reader.readexactly(length), 5) if length else b""
        path = path.split("?")[0]
        if path == "/health":
            reply(200, {"status": "ok"})
        elif path != "/rate":
            reply(404, {"error": "not_found"})
        elif method == "GET":
            reply(200, {"rate": sched.rate})
        elif method in ("PUT", "POST"):
            try:
                data = json.loads(body or b"{}")
                value = data["rate"] if isinstance(data, dict) else data
                sched.set_rate(value, time.monotonic())
                log.info("rate changed to %g rps", sched.rate)
                reply(200, {"rate": sched.rate})
            except (ValueError, KeyError, TypeError) as exc:
                reply(400, {"error": str(exc) or "invalid body, expected {\"rate\": number}"})
        else:
            reply(405, {"error": "method_not_allowed"})
        await writer.drain()
    except Exception:
        pass
    finally:
        writer.close()


async def run(base: str, rate: float, control_port: int = 9000, stats_interval: float = 10.0,
              stop: asyncio.Event | None = None) -> None:
    sched = RateScheduler(rate, time.monotonic())
    stats, rng = Stats(), random.Random()
    stop = stop or asyncio.Event()
    server = await asyncio.start_server(lambda r, w: handle_control(r, w, sched),
                                        "0.0.0.0", control_port)
    limits = httpx.Limits(max_connections=200, max_keepalive_connections=50)
    tasks: set[asyncio.Task] = set()

    async def reporter() -> None:
        last = time.monotonic()
        while not stop.is_set():
            await asyncio.sleep(stats_interval)
            now = time.monotonic()
            log.info(stats.summary(sched.rate, now - last))
            stats.reset_window()
            last = now

    async with httpx.AsyncClient(timeout=5.0, limits=limits) as client:
        rep = asyncio.create_task(reporter())
        log.info("sending to %s at %g rps; control on :%d", base, sched.rate, control_port)
        try:
            while not stop.is_set():
                delay = sched.next_delay(time.monotonic())
                if delay > 0:
                    await asyncio.sleep(delay)
                    if sched.rate <= 0:
                        continue
                if len(tasks) >= 500:  # bound in-flight work when the target stalls
                    stats.failed += 1
                    continue
                t = asyncio.create_task(send_one(client, base, stats, rng))
                tasks.add(t)
                t.add_done_callback(tasks.discard)
                await asyncio.sleep(0)
        finally:
            rep.cancel()
            server.close()
            for t in list(tasks):
                t.cancel()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    base = os.getenv("TARGET_URL", "http://gateway:8000").rstrip("/")
    try:
        rate = validate_rate(os.getenv("LOAD_RATE_RPS", "20"))
    except ValueError:
        log.warning("invalid LOAD_RATE_RPS, using 20")
        rate = 20.0
    while True:  # never exit on unexpected errors
        try:
            asyncio.run(run(base, rate, int(os.getenv("CONTROL_PORT", "9000"))))
            return
        except KeyboardInterrupt:
            return
        except Exception:
            log.exception("load generator crashed, restarting in 2s")
            time.sleep(2)


if __name__ == "__main__":
    main()
