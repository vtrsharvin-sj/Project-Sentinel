"""Reusable in-memory fakes for the docker-py client and an httpx-like client.

Only the subset of the API used by Sentinel is implemented. Every mutating call
is appended to ``FakeDockerClient.calls`` as ``(operation, container_name, ...)``.
"""
from __future__ import annotations

from typing import Any, Optional


class NotFound(Exception):
    """Named like docker.errors.NotFound; code matches on the class name."""


class FakeImage:
    def __init__(self, tags: list[str], env: Optional[dict[str, str]] = None) -> None:
        self.tags = tags
        self.attrs = {"Config": {"Env": [f"{k}={v}" for k, v in (env or {}).items()]}}


class FakeImages:
    """``client.images``: only images registered with ``add`` exist (others raise NotFound)."""

    def __init__(self) -> None:
        self._items: dict[str, FakeImage] = {}

    def add(self, ref: str, env: Optional[dict[str, str]] = None) -> FakeImage:
        self._items[ref] = FakeImage([ref], env)
        return self._items[ref]

    def get(self, ref: str) -> FakeImage:
        if ref not in self._items:
            raise NotFound(ref)
        return self._items[ref]


class FakeContainer:
    def __init__(
        self,
        client: "FakeDockerClient",
        name: str,
        image: str,
        labels: Optional[dict[str, str]] = None,
        env: Optional[dict[str, str]] = None,
        networks: Optional[list[str]] = None,
        mem_limit: int = 0,
        nano_cpus: int = 0,
        restart_policy: str = "",
        healthcheck: Optional[dict[str, Any]] = None,
        status: str = "running",
    ) -> None:
        self._client = client
        self.name = name
        self.image_ref = image
        self.labels = dict(labels or {})
        self.env = dict(env or {})
        self.networks = list(networks or [])
        self.mem_limit = mem_limit
        self.nano_cpus = nano_cpus
        self.restart_policy = restart_policy
        self.healthcheck = healthcheck
        self.status = status
        self.restart_count = 0
        # Collector support (all optional, defaults keep older tests unchanged)
        self.health_status: Optional[str] = None      # "healthy" | "unhealthy" | "starting"
        self.stats_data: Optional[dict[str, Any]] = None
        self.stats_error: Optional[Exception] = None
        self.log_data: list[tuple[float, str]] = []   # (epoch seconds, message)
        self.logs_error: Optional[Exception] = None

    @property
    def image(self) -> FakeImage:
        return FakeImage([self.image_ref])

    @property
    def attrs(self) -> dict[str, Any]:
        cfg: dict[str, Any] = {
            "Image": self.image_ref,
            "Labels": dict(self.labels),
            "Env": [f"{k}={v}" for k, v in self.env.items()],
        }
        if self.healthcheck:
            cfg["Healthcheck"] = {
                "Test": self.healthcheck.get("test"),
                "Interval": self.healthcheck.get("interval"),
                "Timeout": self.healthcheck.get("timeout"),
                "Retries": self.healthcheck.get("retries"),
                "StartPeriod": self.healthcheck.get("start_period"),
            }
        return {
            "Name": "/" + self.name,
            "Config": cfg,
            "HostConfig": {
                "Memory": self.mem_limit,
                "NanoCpus": self.nano_cpus,
                "RestartPolicy": {"Name": self.restart_policy},
            },
            "NetworkSettings": {"Networks": {n: {} for n in self.networks}},
            "State": {"Status": self.status, "Running": self.status == "running",
                      **({"Health": {"Status": self.health_status}} if self.health_status else {})},
            "RestartCount": self.restart_count,
        }

    def reload(self) -> None:
        pass

    def stats(self, stream: bool = False, **_: Any) -> dict[str, Any]:
        if self.stats_error is not None:
            raise self.stats_error
        if self.stats_data is not None:
            return self.stats_data
        return make_stats()

    def logs(self, since: Any = None, timestamps: bool = False, **_: Any) -> bytes:
        if self.logs_error is not None:
            raise self.logs_error
        from datetime import datetime, timezone
        out = []
        for ts, msg in self.log_data:
            if since is not None and ts < float(since):
                continue
            if timestamps:
                stamp = datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f") + "000Z"
                out.append(f"{stamp} {msg}")
            else:
                out.append(msg)
        return ("\n".join(out) + ("\n" if out else "")).encode()

    def restart(self, timeout: int = 10) -> None:
        self._client.calls.append(("restart", self.name))
        self.restart_count += 1
        self.status = "running"

    def stop(self, timeout: int = 10) -> None:
        self._client.calls.append(("stop", self.name))
        self.status = "exited"

    def start(self) -> None:
        self._client.calls.append(("start", self.name))
        self.status = "running"

    def remove(self, force: bool = False, **_: Any) -> None:
        self._client.calls.append(("remove", self.name))
        self._client.containers._items.pop(self.name, None)
        self.status = "removed"


class FakeContainers:
    def __init__(self, client: "FakeDockerClient") -> None:
        self._client = client
        self._items: dict[str, FakeContainer] = {}

    def get(self, name: str) -> FakeContainer:
        try:
            return self._items[name]
        except KeyError:
            raise NotFound(f"No such container: {name}") from None

    def list(self, all: bool = False, filters: Optional[dict[str, Any]] = None, **_: Any) -> list[FakeContainer]:
        items = list(self._items.values())
        if not all:
            items = [c for c in items if c.status == "running"]
        label = (filters or {}).get("label")
        if label:
            key, _, val = label.partition("=")
            items = [c for c in items if key in c.labels and (not val or c.labels[key] == val)]
        return items

    def run(self, image: str, name: Optional[str] = None, detach: bool = True, labels=None,
            environment=None, network: Optional[str] = None, mem_limit=0, nano_cpus=0,
            restart_policy=None, healthcheck=None, **_: Any) -> FakeContainer:
        if name in self._items:
            raise RuntimeError(f"Conflict: container name {name} already in use")
        self._client.calls.append(("run", name, image))
        c = FakeContainer(
            self._client, name or f"fake-{len(self._items)}", image, labels, environment,
            [network] if network else [], mem_limit or 0, nano_cpus or 0,
            (restart_policy or {}).get("Name", ""), healthcheck,
        )
        self._items[c.name] = c
        return c


class FakeNetwork:
    def __init__(self, client: "FakeDockerClient", name: str) -> None:
        self._client = client
        self.name = name

    def connect(self, container: Any, **_: Any) -> None:
        c = self._resolve(container)
        self._client.calls.append(("connect", c.name, self.name))
        if self.name not in c.networks:
            c.networks.append(self.name)

    def disconnect(self, container: Any, force: bool = False) -> None:
        c = self._resolve(container)
        self._client.calls.append(("disconnect", c.name, self.name))
        if self.name in c.networks:
            c.networks.remove(self.name)

    def _resolve(self, container: Any) -> FakeContainer:
        return container if isinstance(container, FakeContainer) else self._client.containers.get(container)


class FakeNetworks:
    def __init__(self, client: "FakeDockerClient") -> None:
        self._client = client
        self._items: dict[str, FakeNetwork] = {}

    def get(self, name: str) -> FakeNetwork:
        return self._items.setdefault(name, FakeNetwork(self._client, name))


class FakeDockerClient:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.containers = FakeContainers(self)
        self.networks = FakeNetworks(self)
        self.images = FakeImages()

    def add(self, name: str, image: str = "", **kwargs: Any) -> FakeContainer:
        """Register a container (not recorded in ``calls``)."""
        c = FakeContainer(self, name, image or f"{name}:latest", **kwargs)
        self.containers._items[name] = c
        return c

    @classmethod
    def demo(cls) -> "FakeDockerClient":
        """Gateway, orders-api, postgres and redis as defined in docker-compose.demo.yml."""
        client = cls()
        hc = {"test": ["CMD", "true"], "interval": 10_000_000_000, "timeout": 3_000_000_000,
              "retries": 3, "start_period": 10_000_000_000}
        specs = [
            ("gateway", "gateway:latest", 256 * 2**20, 500_000_000, "no"),
            ("orders-api", "orders-api:latest", 512 * 2**20, 1_000_000_000, "no"),
            ("postgres", "postgres:16-alpine", 512 * 2**20, 1_000_000_000, "unless-stopped"),
            ("redis", "redis:7-alpine", 128 * 2**20, 250_000_000, "unless-stopped"),
        ]
        for name, image, mem, cpus, policy in specs:
            client.add(
                name, image,
                labels={"sentinel.managed": "true", "sentinel.service": name},
                env={"FAULTY": "0"} if name == "orders-api" else {},
                networks=["sentinel-app"], mem_limit=mem, nano_cpus=cpus,
                restart_policy=policy, healthcheck=hc,
            )
        return client


def make_stats(cpu_total: int = 2_000_000, pre_cpu_total: int = 1_000_000,
               system: int = 20_000_000, pre_system: int = 10_000_000, online_cpus: int = 2,
               mem_usage: int = 100 * 2**20, mem_limit: int = 512 * 2**20, inactive_file: int = 0,
               rx: int = 1000, tx: int = 500) -> dict[str, Any]:
    """Build a docker-py style stats payload (default CPU = 1e6/1e7 * 2 * 100 = 20%)."""
    return {
        "cpu_stats": {"cpu_usage": {"total_usage": cpu_total}, "system_cpu_usage": system,
                      "online_cpus": online_cpus},
        "precpu_stats": {"cpu_usage": {"total_usage": pre_cpu_total}, "system_cpu_usage": pre_system},
        "memory_stats": {"usage": mem_usage, "limit": mem_limit, "stats": {"inactive_file": inactive_file}},
        "networks": {"eth0": {"rx_bytes": rx, "tx_bytes": tx}},
    }


class FakeResponse:
    def __init__(self, status_code: int = 200, json_data: Any = None) -> None:
        self.status_code = status_code
        self._json = json_data

    def json(self) -> Any:
        return self._json


class FakeHttpClient:
    """Records POSTs as ``(url, json)``; ``fail_urls`` get HTTP 500, ``raise_urls`` raise.

    ``get`` serves ``get_responses[url] = (status, json)``; unknown URLs return 404.
    """

    def __init__(self) -> None:
        self.posts: list[tuple[str, Any]] = []
        self.gets: list[str] = []
        self.get_responses: dict[str, tuple[int, Any]] = {}
        self.fail_urls: set[str] = set()
        self.raise_urls: set[str] = set()

    async def get(self, url: str, **_: Any) -> FakeResponse:
        self.gets.append(url)
        if url in self.raise_urls:
            raise ConnectionError(url)
        status, data = self.get_responses.get(url, (404, None))
        return FakeResponse(status, data)

    async def post(self, url: str, json: Any = None, **_: Any) -> FakeResponse:
        self.posts.append((url, json))
        if url in self.raise_urls:
            raise ConnectionError(url)
        return FakeResponse(500 if url in self.fail_urls else 200)
