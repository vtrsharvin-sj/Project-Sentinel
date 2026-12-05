import pytest

from sentinel.audit import AuditLog
from sentinel.db import Database
from sentinel.faults import FaultError, FaultInjector, FaultRefused

from .fakes import FakeDockerClient, FakeHttpClient


@pytest.fixture
def env():
    db = Database(":memory:")
    docker = FakeDockerClient.demo()
    http = FakeHttpClient()
    audit = AuditLog(db)
    return docker, http, db, audit, FaultInjector(docker, http, db, audit)


@pytest.mark.parametrize("scenario,params,expected", [
    ("cpu_hog", {"workers": 2}, {"type": "cpu_hog", "workers": 2}),
    ("memory_hog", {"mb": 300}, {"type": "memory_hog", "mb": 300}),
    ("latency", {"ms": 800}, {"type": "latency", "ms": 800}),
    ("crash", None, {"type": "crash"}),
])
async def test_http_scenarios_post_to_fault_endpoint(env, scenario, params, expected):
    docker, http, db, audit, inj = env
    res = await inj.inject(scenario, params=params, operator="alice")
    assert http.posts == [("http://orders-api:8000/_fault", expected)]
    assert res["target"] == "orders-api"
    entry = audit.query(type="fault_injected")[0]
    assert entry["operator"] == "alice"
    assert entry["payload"]["scenario"] == scenario


async def test_explicit_target_gateway(env):
    _, http, _, _, inj = env
    await inj.inject("latency", target="gateway", params={"ms": 100})
    assert http.posts[0][0] == "http://gateway:8000/_fault"


async def test_database_failure_stops_postgres(env):
    docker, _, _, audit, inj = env
    await inj.inject("database_failure", operator="bob")
    assert docker.containers.get("postgres").status == "exited"
    assert docker.containers.get("orders-api").status == "running"
    assert audit.query(type="fault_injected")[0]["operator"] == "bob"


async def test_bad_deployment_recreates_from_faulty_and_records_previous(env):
    docker, _, db, _, inj = env
    res = await inj.inject("bad_deployment")
    c = docker.containers.get("orders-api")
    assert c.image_ref == "orders-api:faulty"
    assert c.env["FAULTY"] == "1"
    assert c.labels["sentinel.managed"] == "true"
    assert c.networks == ["sentinel-app"]
    assert (c.mem_limit, c.nano_cpus, c.restart_policy) == (512 * 2**20, 1_000_000_000, "no")
    assert c.healthcheck["retries"] == 3 and c.healthcheck["start_period"] == 10_000_000_000
    assert res["previous_tag"] == "latest"
    row = db.query("SELECT * FROM deployments")[0]
    assert (row["service"], row["image_tag"], row["previous_tag"]) == ("orders-api", "faulty", "latest")


async def test_unlabelled_target_is_refused_and_audited(env):
    docker, http, _, audit, inj = env
    docker.add("rogue", "rogue:latest", labels={})
    docker.add("falsy", "x:latest", labels={"sentinel.managed": "false"})
    for name in ("rogue", "falsy"):
        with pytest.raises(FaultError):  # not an HTTP target
            await inj.inject("cpu_hog", target=name)
    with pytest.raises(FaultRefused):
        await inj.inject("database_failure", target="rogue", operator="eve")
    assert docker.containers.get("rogue").status == "running"
    assert http.posts == []
    entry = audit.query(type="fault_refused")[0]
    assert entry["operator"] == "eve" and entry["payload"]["target"] == "rogue"
    assert audit.count(type="fault_injected") == 0


async def test_unlabelled_http_target_refused(env):
    docker, http, _, audit, inj = env
    docker.containers.get("gateway").labels.pop("sentinel.managed")
    with pytest.raises(FaultRefused):
        await inj.inject("latency", target="gateway")
    assert http.posts == []
    assert audit.count(type="fault_refused") == 1


async def test_unknown_container_refused(env):
    docker, _, _, audit, inj = env
    docker.containers._items.pop("postgres")
    with pytest.raises(FaultRefused):
        await inj.inject("database_failure")
    assert audit.count(type="fault_refused") == 1


async def test_unknown_scenario_rejected(env):
    with pytest.raises(FaultError):
        await env[4].inject("meteor")


async def test_reset_after_faults(env):
    docker, http, db, audit, inj = env
    await inj.inject("database_failure")
    await inj.inject("bad_deployment")
    http.posts.clear()
    res = await inj.reset(operator="alice")
    assert docker.containers.get("postgres").status == "running"
    orders = docker.containers.get("orders-api")
    assert orders.image_ref == "orders-api:latest" and orders.env["FAULTY"] == "0"
    assert orders.labels["sentinel.managed"] == "true" and orders.networks == ["sentinel-app"]
    assert res["started"] == ["postgres"] and res["recreated"] == ["orders-api"]
    assert {u for u, _ in http.posts} == {"http://orders-api:8000/_fault", "http://gateway:8000/_fault"}
    assert all(b == {"type": "clear"} for _, b in http.posts)
    # the reset is audited, not recorded as a deployment (only the injection's row exists)
    rows = db.query("SELECT * FROM deployments ORDER BY id")
    assert [(r["image_tag"], r["previous_tag"]) for r in rows] == [("faulty", "latest")]
    assert audit.query(type="fault_injected")[-1]["payload"]["scenario"] == "reset"


async def test_reset_reconnects_isolated_containers(env):
    # Live: an approved `isolate gateway` survived the reset; the gateway stayed unreachable.
    docker, http, db, _, inj = env
    docker.networks.get("sentinel-app").disconnect(docker.containers.get("gateway"))
    assert docker.containers.get("gateway").networks == []
    res = await inj.reset()
    assert res["reconnected"] == ["gateway"]
    assert docker.containers.get("gateway").networks == ["sentinel-app"]
    assert (await inj.reset())["reconnected"] == []


async def test_reset_starts_crashed_container_without_recreate(env):
    docker, http, db, _, inj = env
    docker.containers.get("orders-api").status = "exited"
    res = await inj.reset()
    assert res["started"] == ["orders-api"] and res["recreated"] == []
    assert db.query("SELECT * FROM deployments") == []


async def test_reset_removes_scale_out_replicas(env):
    # Live-server regression: replicas from earlier scale actions survived every reset (and
    # stopped ones were even started again), so the baseline drifted.
    docker, _, _, _, inj = env
    labels = {"sentinel.managed": "true", "sentinel.service": "orders-api",
              "sentinel.replica_of": "orders-api"}
    docker.add("orders-api-2", "orders-api:latest", labels=labels, networks=["sentinel-app"])
    docker.add("orders-api-3", "orders-api:latest", labels=labels, status="exited")
    res = await inj.reset()
    assert sorted(res["removed_replicas"]) == ["orders-api-2", "orders-api-3"]
    assert res["started"] == []
    names = {c.name for c in docker.containers.list(all=True)}
    assert names == {"gateway", "orders-api", "postgres", "redis"}


async def test_reset_tolerates_unreachable_services(env):
    _, http, _, _, inj = env
    http.raise_urls.add("http://gateway:8000/_fault")
    res = await inj.reset()
    assert res["cleared"] == ["orders-api"]


# ----------------------------------------------------------------- AI-authored provenance (task 21.1)
async def test_ai_source_and_short_note_are_audited_with_the_operator(env):
    _, http, _, audit, inj = env
    note = "Checkout slowdown: orders-api becomes slow. " + "x" * 400
    res = await inj.inject("latency", operator="user_alice", source="ai", note=note)
    assert res["source"] == "ai" and http.posts[0][0] == "http://orders-api:8000/_fault"
    entry = audit.query(type="fault_injected")[-1]
    assert entry["operator"] == "user_alice"
    assert entry["payload"]["source"] == "ai" and entry["payload"]["scenario"] == "latency"
    assert entry["payload"]["note"].startswith("Checkout slowdown") and len(entry["payload"]["note"]) <= 200


async def test_manual_faults_default_to_manual_source_without_a_note(env):
    _, _, _, audit, inj = env
    await inj.inject("crash", operator="alice")
    payload = audit.query(type="fault_injected")[-1]["payload"]
    assert payload["source"] == "manual" and "note" not in payload


async def test_note_is_cleaned_and_secrets_redacted(env):
    _, _, _, audit, inj = env
    await inj.inject("crash", operator="alice", source="ai",
                     note="line one\n\x00line two api_key=sk-abcdef1234567890abcdef token=hunter2hunter2")
    note = audit.query(type="fault_injected")[-1]["payload"]["note"]
    assert "\n" not in note and "\x00" not in note
    assert "sk-abcdef1234567890abcdef" not in note and "hunter2hunter2" not in note


async def test_unknown_source_is_rejected_before_anything_is_touched(env):
    docker, http, _, audit, inj = env
    with pytest.raises(FaultError):
        await inj.inject("database_failure", source="robot")
    assert http.posts == [] and docker.containers.get("postgres").status == "running"
    assert audit.count(type="fault_injected") == 0


async def test_refused_ai_fault_is_audited_with_its_source(env):
    docker, _, _, audit, inj = env
    docker.containers.get("postgres").labels.pop("sentinel.managed")
    with pytest.raises(FaultRefused):
        await inj.inject("database_failure", operator="user_alice", source="ai", note="Database outage")
    refused = audit.query(type="fault_refused")[-1]
    assert refused["operator"] == "user_alice"
    assert refused["payload"]["source"] == "ai" and refused["payload"]["note"] == "Database outage"
    assert docker.containers.get("postgres").status == "running"
