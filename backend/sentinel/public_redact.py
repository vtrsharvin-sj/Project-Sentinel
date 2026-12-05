"""Keep the LLM model identifier out of anonymous API reads.

The model id stays in the database, the Audit_Log and reports for traceability, and an
authenticated caller still receives it. When ``PUBLIC_READ_ONLY`` lets a caller read without a
token, JSON and text responses are scrubbed on the way out: the keys in ``MODEL_KEYS`` are
dropped and any known model id inside a string is replaced with ``PLACEHOLDER``.
"""
import json
from typing import Any, Callable, Iterable

from fastapi import FastAPI, Request
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response

MODEL_KEYS = frozenset({"model", "llm_model", "nexus_model"})
PLACEHOLDER = "AI model"
_READ_METHODS = ("GET", "HEAD")


def _usable(ids: Iterable[str]) -> list[str]:
    """Longest first; ids shorter than 6 characters are skipped so plain words are never rewritten."""
    return sorted({i for i in ids if isinstance(i, str) and len(i) >= 6}, key=len, reverse=True)


def strip_model(value: Any, ids: Iterable[str] = ()) -> Any:
    """Return a copy of ``value`` without model keys and without known model ids in strings."""
    known = _usable(ids)

    def walk(v: Any) -> Any:
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items() if k not in MODEL_KEYS}
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, str):
            for i in known:
                if i in v:
                    v = v.replace(i, PLACEHOLDER)
            return v
        return v

    return walk(value)


def install(app: FastAPI, known_ids: Callable[[], Iterable[str]]) -> None:
    """Scrub anonymous (no Authorization header) GET/HEAD responses under ``/api``."""

    async def dispatch(request: Request, call_next: Callable[..., Any]) -> Response:
        response = await call_next(request)
        if (request.method not in _READ_METHODS or request.headers.get("authorization") is not None
                or not request.url.path.startswith("/api") or response.status_code >= 400):
            return response
        ctype = response.headers.get("content-type", "")
        is_json = ctype.startswith("application/json")
        if not (is_json or ctype.startswith("text/")):
            return response
        body = b"".join([chunk async for chunk in response.body_iterator])  # type: ignore[attr-defined]
        ids = list(known_ids())
        try:
            if is_json:
                out = json.dumps(strip_model(json.loads(body), ids), ensure_ascii=False,
                                 separators=(",", ":")).encode("utf-8")
            else:
                text = body.decode("utf-8")
                for i in _usable(ids):
                    text = text.replace(i, PLACEHOLDER)
                out = text.encode("utf-8")
        except (ValueError, UnicodeDecodeError):
            out = body
        headers = {k: v for k, v in response.headers.items() if k.lower() != "content-length"}
        return Response(out, status_code=response.status_code, headers=headers,
                        media_type=None)

    app.add_middleware(BaseHTTPMiddleware, dispatch=dispatch)
