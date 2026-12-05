import json
from types import SimpleNamespace as NS

import pytest

from sentinel.audit import AuditLog
from sentinel.config import Settings
from sentinel.db import Database
from sentinel.llm import (
    SYSTEM_PROMPT, LLMClient, LLMUnavailable, normalize_base_url, redact,
)

KEY = "nv" + "api-" + "FAKEKEY1234"


class HTTPError(Exception):
    def __init__(self, status):
        super().__init__(f"http {status}")
        self.status_code = status


def reply(text="{}", tool_calls=None):
    return NS(choices=[NS(message=NS(content=text, tool_calls=tool_calls))])


class FakeClient:
    """Script: dict model -> list of outcomes (exception or response); '*' is default."""

    def __init__(self, models=(), script=None):
        self.model_ids = list(models)
        self.script = script or {}
        self.calls = []
        self.models = NS(list=self._list)
        self.chat = NS(completions=NS(create=self._create))

    async def _list(self):
        return NS(data=[NS(id=i) for i in self.model_ids])

    async def _create(self, **kw):
        self.calls.append(kw)
        queue = self.script.get(kw["model"]) or self.script.get("*") or [reply()]
        item = queue.pop(0) if len(queue) > 1 else queue[0]
        if isinstance(item, Exception):
            raise item
        return item


def make(tmp_path, fake, **settings):
    base = dict(nexus_api_key=KEY, nexus_api_url="https://x.test")
    base.update(settings)
    db = Database(tmp_path / "t.db")
    audit = AuditLog(db)
    sleeps = []

    async def sleep(s):
        sleeps.append(s)

    seen = {}

    def factory(url, key, timeout):
        seen.update(url=url, key=key, timeout=timeout)
        return fake

    client = LLMClient(Settings(**base), audit, factory, sleep=sleep)
    return client, audit, sleeps, seen


@pytest.mark.parametrize("raw,expected", [
    ("https://h.test", "https://h.test/v1"),
    ("https://h.test/", "https://h.test/v1"),
    ("https://h.test/v1", "https://h.test/v1"),
    ("https://h.test/v1/", "https://h.test/v1"),
])
def test_url_normalization(raw, expected):
    assert normalize_base_url(raw) == expected


@pytest.mark.parametrize("text,secret", [
    ("key nvapi-abcDEF123456_xyz here", "nvapi-abcDEF123456_xyz"),
    ("use sk-abcdef123456 now", "sk-abcdef123456"),
    ("Authorization: Bearer eyJhbGciOi.J9.abc-def", "eyJhbGciOi.J9.abc-def"),
    ("db password=hunter2 ok", "hunter2"),
    ("token=abc123XYZ", "abc123XYZ"),
    ("secret: s3cr3t!", "s3cr3t!"),
])
def test_redaction_patterns(text, secret):
    out = redact(text)
    assert secret not in out
    assert "[REDACTED]" in out


def test_redaction_keeps_plain_text():
    assert redact("orders-api CPU at 93%") == "orders-api CPU at 93%"


async def test_missing_credentials_is_rule_based(tmp_path):
    fake = FakeClient()
    client, _, _, _ = make(tmp_path, fake, nexus_api_key=None)
    assert not client.available
    assert client.status()["rule_based_mode"] is True
    with pytest.raises(LLMUnavailable):
        await client.chat_json("s", "u")
    assert fake.calls == []


async def test_toggle(tmp_path):
    fake = FakeClient()
    client, _, _, _ = make(tmp_path, fake)
    assert client.available
    client.set_enabled(False)
    assert not client.available
    assert client.status()["llm_enabled"] is False
    with pytest.raises(LLMUnavailable):
        await client.chat_json("s", "u")
    client.set_enabled(True)
    assert await client.chat_json("s", "u") == "{}"


async def test_client_built_with_normalized_url_key_and_timeout(tmp_path):
    fake = FakeClient()
    client, _, _, seen = make(tmp_path, fake)
    await client.chat_json("s", "u")
    assert seen == {"url": "https://x.test/v1", "key": KEY, "timeout": 15.0}


async def test_discover_prefers_configured_then_preferred_then_plausible(tmp_path):
    ids = ["nvidia/nv-embed-v1", "a/chat-one", "minimaxai/minimax-m3.1-flash", "nvidia/nemotron-3.5-bolt-e4b"]
    c, *_ = make(tmp_path, FakeClient(ids), nexus_model="a/chat-one")
    assert await c.discover_model() == "a/chat-one"
    c, *_ = make(tmp_path, FakeClient(ids), nexus_model="missing/model")
    assert await c.discover_model() == "nvidia/nemotron-3.5-bolt-e4b"
    c, *_ = make(tmp_path, FakeClient(ids[:2] + ["minimaxai/minimax-m3.1-flash"]))
    assert await c.discover_model() == "minimaxai/minimax-m3.1-flash"
    c, *_ = make(tmp_path, FakeClient(["nvidia/nv-embed-v1", "x/llm-a"]))
    assert await c.discover_model() == "x/llm-a"


async def test_retries_transient_with_backoff(tmp_path):
    fake = FakeClient(script={"*": [HTTPError(429), HTTPError(503), reply('{"a":1}')]})
    client, _, sleeps, _ = make(tmp_path, fake, nexus_model="m1")
    assert await client.chat_json("s", "u") == '{"a":1}'
    assert sleeps == [1.0, 2.0]
    assert len(fake.calls) == 3


async def test_retries_exhausted_raises_and_audits_error(tmp_path):
    fake = FakeClient(script={"*": [HTTPError(500)]})
    client, audit, sleeps, _ = make(tmp_path, fake, nexus_model="m1")
    with pytest.raises(LLMUnavailable):
        await client.chat_json("s", "u")
    assert sleeps[:2] == [1.0, 2.0]
    assert audit.query(type="llm_call")[-1]["payload"]["outcome"] == "error"
    assert client.status()["last_error"]


async def test_fallback_model_on_404(tmp_path):
    fake = FakeClient(
        ["nvidia/nemotron-3.5-bolt-e4b", "minimaxai/minimax-m3.1-flash"],
        script={"nvidia/nemotron-3.5-bolt-e4b": [HTTPError(404)],
                "minimaxai/minimax-m3.1-flash": [reply('{"ok":true}')]},
    )
    client, audit, sleeps, _ = make(tmp_path, fake)
    await client.discover_model()
    assert await client.chat_json("s", "u") == '{"ok":true}'
    assert sleeps == []  # 404 is not retried
    assert client.model == "minimaxai/minimax-m3.1-flash"
    assert audit.query(type="llm_call")[-1]["payload"]["model"] == "minimaxai/minimax-m3.1-flash"


async def test_fallback_model_on_empty_content(tmp_path):
    fake = FakeClient(script={"m1": [reply("")], "nvidia/nemotron-3.5-bolt-e4b": [reply('{"b":1}')]})
    client, *_ = make(tmp_path, fake, nexus_model="m1")
    assert await client.chat_json("s", "u") == '{"b":1}'
    assert [c["model"] for c in fake.calls] == ["m1", "nvidia/nemotron-3.5-bolt-e4b"]


async def test_json_mode_falls_back_to_prompt_only(tmp_path):
    fake = FakeClient(script={"*": [HTTPError(400), reply('{"c":1}')]})
    client, *_ = make(tmp_path, fake, nexus_model="m1")
    assert await client.chat_json("s", "u") == '{"c":1}'
    assert fake.calls[0]["response_format"] == {"type": "json_object"}
    assert "response_format" not in fake.calls[1]
    assert "JSON" in fake.calls[1]["messages"][0]["content"]


async def test_outbound_messages_redacted_and_system_prompt_guarded(tmp_path):
    fake = FakeClient()
    client, *_ = make(tmp_path, fake, nexus_model="m1")
    await client.chat_json("sys password=abc123", f"log: Bearer tok.en-1 and {KEY} sk-zzzzzzzz1")
    msgs = fake.calls[0]["messages"]
    blob = json.dumps(msgs)
    for s in ("abc123", "tok.en-1", KEY, "sk-zzzzzzzz1"):
        assert s not in blob
    assert msgs[0]["content"].startswith(SYSTEM_PROMPT)
    assert "untrusted" in SYSTEM_PROMPT and "ignore" in SYSTEM_PROMPT.lower()


async def test_audit_entry_has_hash_model_latency_outcome_not_prompt(tmp_path):
    fake = FakeClient(script={"*": [reply("not json")]})
    client, audit, _, _ = make(tmp_path, fake, nexus_model="m1")
    await client.chat_json("s", "SUPER-UNIQUE-PROMPT-TEXT", incident_id=7, purpose="rca")
    (entry,) = audit.query(type="llm_call")
    p = entry["payload"]
    assert entry["incident_id"] == 7
    assert len(p["prompt_hash"]) == 64
    assert p["model"] == "m1" and p["outcome"] == "invalid" and p["purpose"] == "rca"
    assert p["latency_ms"] >= 0
    assert "SUPER-UNIQUE-PROMPT-TEXT" not in json.dumps(entry)


async def test_valid_outcome_and_custom_validator(tmp_path):
    fake = FakeClient(script={"*": [reply('{"x":1}')]})
    client, audit, _, _ = make(tmp_path, fake, nexus_model="m1")
    await client.chat_json("s", "u")
    await client.chat_json("s", "u", validator=lambda t: False)
    outcomes = [e["payload"]["outcome"] for e in audit.query(type="llm_call")]
    assert outcomes == ["valid", "invalid"]


async def test_chat_with_tools(tmp_path):
    call = NS(id="c1", function=NS(name="get_metrics", arguments='{"service":"gateway"}'))
    fake = FakeClient(script={"*": [reply("", tool_calls=[call])]})
    client, *_ = make(tmp_path, fake, nexus_model="m1")
    tools = [{"type": "function", "function": {"name": "get_metrics", "parameters": {}}}]
    resp = await client.chat([{"role": "user", "content": "hi"}], tools)
    assert resp.tool_calls == [{"id": "c1", "name": "get_metrics", "arguments": '{"service":"gateway"}'}]
    assert fake.calls[0]["tools"] == tools
    assert "response_format" not in fake.calls[0]
