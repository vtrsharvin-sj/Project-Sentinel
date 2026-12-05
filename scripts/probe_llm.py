"""Probe an OpenAI-compatible LLM API (default: NVIDIA NIM). Reads NEXUS_API_KEY / NEXUS_API_URL from .env.

The URL may or may not end in /v1. Never prints the API key.
Usage: backend/.venv/Scripts/python scripts/probe_llm.py [model ...]
Without arguments it tests the PREFERRED models that the server lists.
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
PREFERRED = (
    "meta/llama-3.3-70b-instruct",
    "meta/llama-3.1-70b-instruct",
    "meta/llama-3.1-8b-instruct",
    "mistralai/mistral-small-24b-instruct",
    "nvidia/llama-3.1-nemotron-70b-instruct",
)
SKIP = ("embed", "whisper", "tts", "dall", "image", "moderation", "rerank", "audio")


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def main() -> int:
    env = load_env(ROOT / ".env")
    key, url = env.get("NEXUS_API_KEY", ""), env.get("NEXUS_API_URL", "").rstrip("/")
    if not key or not url:
        print("NEXUS_API_KEY or NEXUS_API_URL missing in .env")
        return 1
    base = url[:-3] if url.endswith("/v1") else url
    headers = {"Authorization": f"Bearer {key}"}
    with httpx.Client(timeout=60) as c:
        t = time.perf_counter()
        r = c.get(f"{base}/v1/models", headers=headers)
        print(f"GET /v1/models -> {r.status_code} in {(time.perf_counter() - t) * 1000:.0f} ms")
        if r.status_code != 200:
            print(r.text[:300].replace(key, "***"))
            return 1
        ids = [m.get("id", "") for m in r.json().get("data", [])]
        print(f"Models ({len(ids)}):")
        for i in ids:
            print(f"  {i}")
        chat = [i for i in ids if not any(s in i.lower() for s in SKIP)]
        if not chat:
            print("No chat-capable model found")
            return 1
        wanted = sys.argv[1:] or [m for m in PREFERRED if m in ids] or chat[:3]
        body = {
            "messages": [
                {"role": "system", "content": "Reply with a single JSON object only."},
                {"role": "user", "content": 'Return {"status":"ok","n":3}'},
            ],
            "max_tokens": 100,
            "temperature": 0,
        }
        for model in wanted:
            print(f"== {model}")
            for label, extra in (
                ("json_object mode", {"response_format": {"type": "json_object"}}),
                ("prompt-only", {}),
            ):
                t = time.perf_counter()
                try:
                    r = c.post(f"{base}/v1/chat/completions", headers=headers,
                               json={"model": model, **body, **extra})
                except httpx.HTTPError as exc:
                    print(f"  [{label}] error: {type(exc).__name__}")
                    continue
                ms = (time.perf_counter() - t) * 1000
                print(f"  [{label}] -> {r.status_code} in {ms:.0f} ms")
                if r.status_code != 200:
                    print("   ", r.text[:200].replace(key, "***"))
                    continue
                text = r.json()["choices"][0]["message"]["content"] or ""
                try:
                    json.loads(text)
                    ok = "yes"
                except ValueError:
                    ok = "no"
                print(f"    content: {text[:120]!r} valid JSON: {ok}")
    return 0


if __name__ == "__main__":
    sys.exit(main())


