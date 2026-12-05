import json

import pytest

from sentinel import audit as audit_events
from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.executor import ActionResult, Executor, split_image
from sentinel.models import RecoveryAction
from sentinel.safeguards import Safeguards

from .fakes import FakeDockerClient


def make(approved_actions=(), **settings):
    settings.setdefault("cool_down_seconds", 0)
    s = Settings(**settings)
    db = Database(":memory:")
    audit = AuditLog(db)
    docker = FakeDockerClient.demo()
    sg = Safeguards(db, audit, s)
    ex = Executor(docker, db, audit, sg, s, scalable_services={"orders-api"})
    return ex, docker, db, audit, sg


def act(type_, target="orders-api", **kw):
    return RecoveryAction(type=type_, target=target, reason="t", **kw)


def approve(db, action_id):
    db.insert("approvals", {"action_id": action_id, "status": "approved", "decided_ts": 1.0, "expires_ts": None})


def planned(db, type_, target, **kw):
    a = act(type_, target, **kw)
    a.id = db.insert("actions", {"type": type_, "target": target, "status": "planned", "attempt": 1,
                                 "created_ts": 1.0})
    return a


def payload_types(audit):
    return [e["type"] for e in audit.query()]


def test_split_image():
    assert split_image("orders-api:v2") == ("orders-api", "v2")
    assert split_image("localhost:5000/orders-api") == ("localhost:5000/orders-api", "latest")
    assert split_image("a/b:1@sha256:abc") == ("a/b", "1")


async def test_restart_executes_and_audits():
    ex, docker, db, audit, _ = make()
    res = await ex.apply(act("restart"))
    assert isinstance(res, ActionResult) and res.status == "executed" and res.duration >= 0
    assert ("restart", "orders-api") in docker.calls
    rows = db.query("SELECT * FROM actions")
    assert len(rows) == 1 and rows[0]["status"] == "executed"
    entry = audit.query(type=audit_events.ACTION_EXECUTED)[0]
    assert entry["payload"]["before"]["restart_count"] == 0
    assert entry["payload"]["after"]["restart_count"] == 1


async def test_existing_planned_row_is_updated_not_duplicated():
    ex, docker, db, _, _ = make()
    a = planned(db, "restart", "redis")
    res = await ex.apply(a)
    assert res.status == "executed" and res.action_id == a.id
    rows = db.query("SELECT * FROM actions")
    assert [r["status"] for r in rows] == ["executed"]


async def test_docker_failure_marks_failed():
    ex, docker, db, audit, _ = make()
    docker.containers.get("redis").restart = lambda timeout=10: (_ for _ in ()).throw(RuntimeError("boom"))
    res = await ex.apply(act("restart", "redis"))
    assert res.status == "failed" and "boom" in res.detail
    assert db.query("SELECT status FROM actions")[0]["status"] == "failed"
    assert audit.query(type=audit_events.ACTION_EXECUTED)[0]["payload"]["status"] == "failed"


async def test_unmanaged_container_refused_untouched():
    ex, docker, db, audit, _ = make()
    docker.add("stranger", "x:1", labels={})
    res = await ex.apply(act("restart", "stranger"))
    assert res.status == "refused"
    assert docker.calls == []
    assert audit.count(type=audit_events.ACTION_REFUSED) == 1


async def test_unknown_container_refused():
    ex, docker, _, _, _ = make()
    assert (await ex.apply(act("restart", "ghost"))).status == "refused"
    assert docker.calls == []


async def test_non_allowlisted_refused():
    ex, docker, _, _, _ = make()
    assert (await ex.apply(act("delete"))).status == "refused"
    assert docker.calls == []


async def test_executor_rechecks_label_itself():
    ex, docker, db, audit, sg = make()
    # a safeguard that wrongly allows must not get past the executor's own label check
    from sentinel.safeguards import GuardDecision, ALLOW
    docker.add("stranger", "x:1", labels={})
    sg.check = lambda action, lookup, now=None: GuardDecision(ALLOW)
    res = await ex.apply(act("restart", "stranger"))
    assert res.status == "refused" and docker.calls == []
    assert audit.count(type=audit_events.ACTION_REFUSED) == 1


async def test_sensitive_needs_approval_then_runs():
    ex, docker, db, _, _ = make()
    a = planned(db, "isolate", "orders-api")
    res = await ex.apply(a)
    assert res.status == "needs_approval" and docker.calls == []
    approve(db, a.id)
    res = await ex.apply(a)
    assert res.status == "executed"
    assert "sentinel-app" not in docker.containers.get("orders-api").networks
    assert ("disconnect", "orders-api", "sentinel-app") in docker.calls


async def test_isolate_when_not_connected_fails():
    ex, docker, db, _, _ = make()
    docker.containers.get("redis").networks.clear()
    a = planned(db, "isolate", "redis")
    approve(db, a.id)
    assert (await ex.apply(a)).status == "failed"


async def test_dry_run_leaves_everything_untouched():
    ex, docker, db, audit, _ = make(dry_run=True)
    for t in ("restart", "scale"):
        res = await ex.apply(act(t))
        assert res.status == "dry_run"
    assert docker.calls == [] and len(docker.containers._items) == 4
    assert db.query("SELECT * FROM actions") == []
    assert audit.count(type=audit_events.DRY_RUN_ACTION) == 2
    assert audit.count(type=audit_events.ACTION_EXECUTED) == 0


async def test_cool_down_defers():
    ex, docker, _, _, _ = make(cool_down_seconds=60)
    assert (await ex.apply(act("restart"))).status == "executed"
    res = await ex.apply(act("restart"))
    assert res.status == "deferred" and res.retry_after and res.retry_after > 0
    assert docker.calls.count(("restart", "orders-api")) == 1


async def test_rate_limit_defers():
    ex, docker, _, _, _ = make(rate_limit_actions=2)
    assert (await ex.apply(act("restart", "redis"))).status == "executed"
    assert (await ex.apply(act("restart", "postgres"))).status == "executed"
    assert (await ex.apply(act("restart", "gateway"))).status == "deferred"
    assert ("restart", "gateway") not in docker.calls


async def test_scale_up_clones_config_and_respects_max():
    ex, docker, db, _, _ = make(max_replicas=3)
    src = docker.containers.get("orders-api")
    assert (await ex.apply(act("scale"))).status == "executed"
    rep = docker.containers.get("orders-api-2")
    assert rep.image_ref == src.image_ref
    assert rep.labels["sentinel.managed"] == "true" and rep.labels["sentinel.service"] == "orders-api"
    assert rep.env == src.env and rep.networks == ["sentinel-app"]
    assert rep.mem_limit == src.mem_limit and rep.nano_cpus == src.nano_cpus
    assert (await ex.apply(act("scale"))).status == "executed"
    assert "orders-api-3" in docker.containers._items
    res = await ex.apply(act("scale"))
    assert res.status == "refused" and "maximum" in res.detail
    assert len(docker.containers._items) == 6


async def test_scale_up_replica_drops_compose_labels():
    # Compose adopts containers that carry its project/service labels: a later
    # `docker compose up` would then remove the surplus "instances", including the primary.
    ex, docker, _, _, _ = make()
    src = docker.containers.get("orders-api")
    src.labels.update({"com.docker.compose.project": "sentinel", "com.docker.compose.service": "orders-api",
                       "com.docker.compose.container-number": "1"})
    assert (await ex.apply(act("scale"))).status == "executed"
    rep = docker.containers.get("orders-api-2")
    # Overridden with "" (not dropped): Docker would otherwise merge the image's compose labels.
    compose = {k: v for k, v in rep.labels.items() if k.startswith("com.docker.compose.")}
    assert compose and set(compose.values()) == {""}
    assert rep.labels["sentinel.replica_of"] == "orders-api" and rep.labels["sentinel.managed"] == "true"
    assert src.labels["com.docker.compose.service"] == "orders-api"


async def test_scale_non_scalable_refused():
    ex, docker, _, _, _ = make()
    res = await ex.apply(act("scale", "postgres"))
    assert res.status == "refused" and docker.calls == []


async def test_scale_down_removes_replicas_and_respects_min():
    ex, docker, _, _, _ = make(max_replicas=3)
    await ex.apply(act("scale"))
    await ex.apply(act("scale"))
    down = act("scale", params={"direction": "down"})
    assert (await ex.apply(down)).status == "executed"
    assert "orders-api-3" not in docker.containers._items and "orders-api-2" in docker.containers._items
    assert (await ex.apply(down)).status == "executed"
    res = await ex.apply(down)
    assert res.status == "refused" and "minimum" in res.detail
    assert "orders-api" in docker.containers._items


async def test_scale_with_min_replicas_two_keeps_one_replica():
    ex, docker, _, _, _ = make(min_replicas=2, max_replicas=3)
    await ex.apply(act("scale"))
    assert (await ex.apply(act("scale", params={"direction": "down"}))).status == "refused"


async def test_rollback_uses_deployments_table():
    ex, docker, db, audit, _ = make()
    docker.containers.get("orders-api").image_ref = "orders-api:v2"
    docker.containers.get("orders-api").env["FAULTY"] = "1"
    db.insert("deployments", {"service": "orders-api", "image_tag": "v2", "previous_tag": "v1", "ts": 10.0})
    a = planned(db, "rollback", "orders-api")
    approve(db, a.id)
    res = await ex.apply(a)
    assert res.status == "executed", res.detail
    new = docker.containers.get("orders-api")
    assert new.image_ref == "orders-api:v1"
    assert new.labels["sentinel.managed"] == "true" and new.networks == ["sentinel-app"]
    assert new.env == {"FAULTY": "1"}
    latest = db.query_one("SELECT * FROM deployments ORDER BY id DESC LIMIT 1")
    assert (latest["image_tag"], latest["previous_tag"]) == ("v1", "v2")
    assert res.before["image"] == "orders-api:v2" and res.after["image"] == "orders-api:v1"


async def test_rollback_does_not_carry_the_old_image_env_defaults():
    # Live: orders-api:faulty bakes FAULTY=1; the rollback copied it onto orders-api:latest and
    # the "good" image kept failing. Settings that differ from the image defaults are kept.
    ex, docker, db, _, _ = make()
    c = docker.containers.get("orders-api")
    c.image_ref = "orders-api:faulty"
    c.env.update({"FAULTY": "1", "PATH": "/usr/local/bin", "DATABASE_URL": "postgres://db"})
    docker.images.add("orders-api:faulty", env={"FAULTY": "1", "PATH": "/usr/local/bin"})
    db.insert("deployments", {"service": "orders-api", "image_tag": "faulty", "previous_tag": "latest", "ts": 10.0})
    a = planned(db, "rollback", "orders-api")
    approve(db, a.id)
    res = await ex.apply(a)
    assert res.status == "executed", res.detail
    new = docker.containers.get("orders-api")
    assert new.image_ref == "orders-api:latest"
    assert new.env == {"DATABASE_URL": "postgres://db"}


async def test_rollback_never_rolls_back_a_rollback_to_the_bad_tag():
    # Live: after faulty->latest had been rolled back, a later (misdiagnosed) rollback read only
    # the newest row (latest, previous faulty) and re-deployed orders-api:faulty.
    ex, docker, db, _, _ = make()
    for i, (tag, prev) in enumerate([("v1", "v0"), ("faulty", "v1"), ("v1", "faulty")]):
        db.insert("deployments", {"service": "orders-api", "image_tag": tag, "previous_tag": prev, "ts": float(i)})
    docker.containers.get("orders-api").image_ref = "orders-api:v1"
    a = planned(db, "rollback", "orders-api")
    approve(db, a.id)
    res = await ex.apply(a)
    assert res.status == "executed", res.detail
    assert docker.containers.get("orders-api").image_ref == "orders-api:v0"

    # after inject (faulty) + rollback there is nothing left to roll back to: refuse, touch nothing
    ex2, docker2, db2, _, _ = make()
    db2.insert("deployments", {"service": "orders-api", "image_tag": "faulty", "previous_tag": "latest", "ts": 1.0})
    db2.insert("deployments", {"service": "orders-api", "image_tag": "latest", "previous_tag": "faulty", "ts": 2.0})
    b = planned(db2, "rollback", "orders-api")
    approve(db2, b.id)
    res2 = await ex2.apply(b)
    assert res2.status == "failed" and "no previous image tag" in res2.detail
    assert docker2.containers.get("orders-api").image_ref == "orders-api:latest"


async def test_rollback_without_history_fails_and_leaves_container():
    ex, docker, db, _, _ = make()
    a = planned(db, "rollback", "orders-api")
    approve(db, a.id)
    res = await ex.apply(a)
    assert res.status == "failed" and "previous" in res.detail
    assert ("remove", "orders-api") not in docker.calls
    assert db.get("actions", a.id)["status"] == "failed"


async def test_rollback_restores_container_when_new_image_fails():
    ex, docker, db, _, _ = make()
    db.insert("deployments", {"service": "orders-api", "image_tag": "latest", "previous_tag": "v0", "ts": 1.0})
    a = planned(db, "rollback", "orders-api")
    approve(db, a.id)
    real_run = docker.containers.run

    def run(image, **kw):
        if image.endswith(":v0"):
            raise RuntimeError("image not found")
        return real_run(image, **kw)

    docker.containers.run = run
    res = await ex.apply(a)
    assert res.status == "failed"
    assert docker.containers.get("orders-api").image_ref == "orders-api:latest"


async def test_audit_payload_is_json_serialisable():
    ex, _, _, audit, _ = make()
    await ex.apply(act("restart"))
    e = audit.query(type=audit_events.ACTION_EXECUTED)[0]
    json.dumps(e["payload"])
    assert {"before", "after", "duration", "detail", "status"} <= set(e["payload"])


async def test_scale_accepts_autoscaler_direction_names():
    ex, docker, _, _, _ = make(max_replicas=3)
    assert (await ex.apply(act("scale", params={"direction": "scale_up"}))).status == "executed"
    assert "orders-api-2" in docker.containers._items
    assert (await ex.apply(act("scale", params={"direction": "scale_down"}))).status == "executed"
    assert "orders-api-2" not in docker.containers._items


def test_labels_lookup_is_public():
    ex, _, _, _, _ = make()
    assert ex.labels_lookup("orders-api")["sentinel.managed"] == "true"
    assert ex.labels_lookup("missing") is None
