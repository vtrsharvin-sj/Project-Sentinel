"""Notifier: outbound Slack-compatible webhook messages.

Sends a JSON payload to ``settings.webhook_url`` (when configured) on
incident_created, approval_needed, incident_resolved and incident_escalated.
Payloads carry ids, service names, states, severity and links only. Delivery is
retried with exponential backoff; a final failure is audited as
``notification_failed`` and never raised into the pipeline.
"""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, Iterable, Optional

import httpx

from .audit import NOTIFICATION_FAILED, AuditLog
from .config import Settings

log = logging.getLogger(__name__)

INCIDENT_CREATED = "incident_created"
APPROVAL_NEEDED = "approval_needed"
INCIDENT_RESOLVED = "incident_resolved"
INCIDENT_ESCALATED = "incident_escalated"
EVENTS = (INCIDENT_CREATED, APPROVAL_NEEDED, INCIDENT_RESOLVED, INCIDENT_ESCALATED)

RETRIES = 3
BACKOFF_BASE_SECONDS = 1.0
REDACTED = "[REDACTED]"

_TITLES = {
    INCIDENT_CREATED: "Incident created",
    APPROVAL_NEEDED: "Approval needed",
    INCIDENT_RESOLVED: "Incident resolved",
    INCIDENT_ESCALATED: "Incident escalated",
}
_COLORS = {
    INCIDENT_CREATED: "#d9534f",
    APPROVAL_NEEDED: "#f0ad4e",
    INCIDENT_RESOLVED: "#5cb85c",
    INCIDENT_ESCALATED: "#8b0000",
}

_SECRET_PATTERNS = [
    re.compile(r"https?://\S*", re.I),  # URLs may embed webhook tokens; links are added separately
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]+", re.I),
    re.compile(r"\b(?:sk|pk|rk|xox[abprs]?|ghp|gho|AKIA)[-_A-Za-z0-9]{8,}"),
    re.compile(r"(?i)\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization)\b\s*[=:]\s*\S+"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*"),  # JWT
    re.compile(r"\b[A-Fa-f0-9]{32,}\b"),
    re.compile(r"\b[A-Za-z0-9+/_-]{40,}={0,2}"),
]


def sanitize_text(value: Any, secrets: Iterable[str] = ()) -> str:
    """Redact configured secret values and anything matching a secret pattern."""
    text = str(value)
    for s in sorted({s for s in secrets if s}, key=len, reverse=True):
        text = text.replace(s, REDACTED)
    for pat in _SECRET_PATTERNS:
        text = pat.sub(REDACTED, text)
    return text


def settings_secrets(settings: Settings) -> list[str]:
    return [s for s in (settings.nexus_api_key, settings.nexus_api_url, settings.webhook_url) if s]


def _services(incident: dict[str, Any]) -> list[str]:
    names: list[Any] = []
    svcs = incident.get("services")
    if isinstance(svcs, (list, tuple, set)):
        names.extend(svcs)
    for key in ("service", "root_candidate"):
        if incident.get(key):
            names.append(incident[key])
    seen: list[str] = []
    for n in names:
        if str(n) not in seen:
            seen.append(str(n))
    return seen


def build_payload(event: str, incident: dict[str, Any], secrets: Iterable[str] = ()) -> dict[str, Any]:
    """Pure function: build a Slack-compatible payload from a whitelist of fields.

    Only the incident id, service names, state, severity, approval id and link are
    read. Log messages, evidence, reports and every other key are ignored.
    """
    secrets = tuple(secrets)

    def clean(v: Any) -> str:
        return sanitize_text(v, secrets)

    inc_id = incident.get("id", incident.get("incident_id"))
    services = [clean(s) for s in _services(incident)]
    fields: list[dict[str, Any]] = []

    def add(title: str, value: Any) -> None:
        if value is not None and value != "":
            fields.append({"title": title, "value": clean(value), "short": True})

    add("Incident", inc_id)
    add("Services", ", ".join(services))
    add("State", incident.get("state"))
    add("Severity", incident.get("severity"))
    add("Approval", incident.get("approval_id"))
    link = incident.get("link")
    link_text = None
    if isinstance(link, str) and re.match(r"^https?://[^\s]+$", link) and not any(s and s in link for s in secrets):
        # keep the link only if it contains no secret-looking query/token part
        if "?" not in link and "@" not in link and not _SECRET_PATTERNS[2].search(link):
            link_text = link
    if link_text:
        fields.append({"title": "Link", "value": link_text, "short": False})

    title = _TITLES.get(event, clean(event))
    text = title
    if inc_id is not None:
        text += f" #{clean(inc_id)}"
    if services:
        text += f" ({', '.join(services)})"
    if link_text:
        text += f" {link_text}"
    return {
        "text": text,
        "event": clean(event),
        "incident_id": inc_id if isinstance(inc_id, int) else None,
        "attachments": [{"color": _COLORS.get(event, "#808080"), "fallback": text, "fields": fields}],
    }


class Notifier:
    def __init__(
        self,
        settings: Settings,
        audit: AuditLog,
        http_client: Optional[httpx.AsyncClient] = None,
        sleep=asyncio.sleep,
    ) -> None:
        self._settings = settings
        self._audit = audit
        self._client = http_client
        self._sleep = sleep

    @property
    def enabled(self) -> bool:
        return bool(self._settings.webhook_url)

    async def notify(self, event: str, incident: dict[str, Any]) -> bool:
        """Send a notification. Returns True on delivery; never raises."""
        url = self._settings.webhook_url
        if not url:
            return False
        secrets = settings_secrets(self._settings)
        incident_id = None
        attempts = 0
        error = ""
        try:
            raw_id = incident.get("id", incident.get("incident_id"))
            incident_id = raw_id if isinstance(raw_id, int) else None
            payload = build_payload(event, incident, secrets)
            for attempt in range(RETRIES + 1):
                attempts = attempt + 1
                try:
                    resp = await self._post(url, payload)
                    if resp.status_code < 400:
                        return True
                    error = f"HTTP {resp.status_code}"
                except Exception as exc:  # noqa: BLE001 - delivery errors must not escape
                    error = f"{type(exc).__name__}: {exc}"
                if attempt < RETRIES:
                    await self._sleep(BACKOFF_BASE_SECONDS * (2 ** attempt))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            error = f"{type(exc).__name__}: {exc}"
        self._record_failure(event, incident_id, attempts, error, secrets)
        return False

    async def _post(self, url: str, payload: dict[str, Any]) -> httpx.Response:
        if self._client is not None:
            return await self._client.post(url, json=payload)
        async with httpx.AsyncClient(timeout=5.0) as client:
            return await client.post(url, json=payload)

    def _record_failure(self, event: str, incident_id: Optional[int], attempts: int,
                        error: str, secrets: list[str]) -> None:
        try:
            self._audit.append(
                NOTIFICATION_FAILED,
                incident_id=incident_id,
                payload={
                    "event": sanitize_text(event, secrets),
                    "attempts": attempts,
                    "error": sanitize_text(error, secrets)[:200],
                },
            )
        except Exception:  # noqa: BLE001
            log.exception("could not audit notification failure")
