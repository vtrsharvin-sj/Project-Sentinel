"""Tests for the Notifier. Property 39: Notification payload contains no secrets."""
import json

import httpx
import pytest
from hypothesis import given, settings as hsettings, strategies as st

from sentinel.audit import NOTIFICATION_FAILED, AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.notifier import EVENTS, Notifier, build_payload, sanitize_text

URL = "https://hooks.example.com/services/T000/B000/XXXXSECRETTOKEN"
KEY = "sk-live-abcdef1234567890"
INCIDENT = {
    "id": 7, "state": "detected", "severity": 3, "services": ["orders-api", "postgres"],
    "link": "http://sentinel.local/incidents/7",
    "message": "password=hunter2 raw log line", "logs": ["boom"],
}


def make(handler, **kw):
    db = Database(":memory:")
    audit = AuditLog(db)
    s = Settings(webhook_url=kw.pop("url", URL), nexus_api_key=KEY)
    sleeps: list[float] = []

    async def sleep(d):
        sleeps.append(d)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return Notifier(s, audit, client, sleep), audit, sleeps, s


def test_payload_shape_and_no_raw_logs():
    p = build_payload("incident_created", INCIDENT, [URL, KEY])
    assert "orders-api" in p["text"] and p["attachments"][0]["fields"]
    blob = json.dumps(p)
    assert "hunter2" not in blob and "raw log" not in blob and "boom" not in blob


def test_sanitize_redacts_patterns():
    for s in ("Bearer abc.def.ghi", "api_key=zzz", "sk-abcdefgh12345", "https://x.io/hook/abc"):
        assert "[REDACTED]" in sanitize_text(s)


async def test_success_posts_json_once():
    calls = []

    def handler(req):
        calls.append(json.loads(req.content))
        return httpx.Response(200)

    n, audit, sleeps, _ = make(handler)
    assert await n.notify("incident_resolved", INCIDENT) is True
    assert len(calls) == 1 and "attachments" in calls[0] and sleeps == []


async def test_retries_with_backoff_then_audits_failure():
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(500)

    n, audit, sleeps, _ = make(handler)
    assert await n.notify("incident_escalated", INCIDENT) is False
    assert len(calls) == 4 and sleeps == [1.0, 2.0, 4.0]
    rows = audit.query(type=NOTIFICATION_FAILED)
    assert len(rows) == 1 and rows[0]["incident_id"] == 7
    assert URL not in json.dumps(rows[0]["payload"])


async def test_recovers_after_transient_failure():
    state = {"n": 0}

    def handler(req):
        state["n"] += 1
        if state["n"] < 3:
            raise httpx.ConnectError("down", request=req)
        return httpx.Response(204)

    n, audit, sleeps, _ = make(handler)
    assert await n.notify("incident_created", INCIDENT) is True
    assert audit.count(type=NOTIFICATION_FAILED) == 0 and len(sleeps) == 2


async def test_noop_without_url():
    def handler(req):
        raise AssertionError("must not be called")

    n, audit, _, _ = make(handler, url=None)
    assert n.enabled is False
    assert await n.notify("incident_created", INCIDENT) is False
    assert audit.count() == 0


async def test_exception_in_audit_does_not_raise():
    n, audit, _, _ = make(lambda r: httpx.Response(500))
    audit.append = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("db gone"))
    assert await n.notify("incident_created", INCIDENT) is False


# Feature: project-sentinel, Property 39: Notification payload contains no secrets
# **Validates: Requirements 23.3, 23.4**
# Secrets contain a digit (like real keys) so they cannot collide with static
# letters-only payload words such as "attachments" (found as a flaky counterexample).
_secret = st.text(alphabet="abcdefghijklmnopqrstuvwxyz0123456789", min_size=8, max_size=30).filter(
    lambda s: any(c.isdigit() for c in s))
_name = st.text(alphabet="abcdefghijklmnopqrstuvwxyz-", min_size=1, max_size=15)


@hsettings(max_examples=60, deadline=None)
@given(
    secrets=st.lists(_secret, min_size=1, max_size=3, unique=True),
    names=st.lists(_name, max_size=3),
    log=st.text(min_size=1, max_size=60),
    event=st.sampled_from(EVENTS),
    fail=st.booleans(),
)
def test_property_39_no_secrets_and_never_raises(secrets, names, log, event, fail):
    import asyncio
    asyncio.run(_property_39(secrets, names, log, event, fail))


async def _property_39(secrets, names, log, event, fail):
    # service names that equal a secret are the one way a whitelisted field could leak
    inc = {"id": 1, "state": "detected", "severity": 2, "services": names + [secrets[0]],
           "message": log, "log": log, "logs": [log], "evidence": [log],
           "link": "http://sentinel.local/incidents/1"}
    payload = build_payload(event, inc, secrets)
    blob = json.dumps(payload)
    for s in secrets:
        assert s not in blob
    assert "evidence" not in blob and '"logs"' not in blob

    def handler(req):
        if fail:
            raise httpx.ConnectError("x", request=req)
        return httpx.Response(200)

    db = Database(":memory:")
    n = Notifier(Settings(webhook_url=URL, nexus_api_key=secrets[0]), AuditLog(db),
                 httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                 sleep=lambda d: _noop())
    assert await n.notify(event, inc) is (not fail)


async def _noop():
    return None
