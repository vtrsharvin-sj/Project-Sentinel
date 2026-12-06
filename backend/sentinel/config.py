"""Settings, Config_Parser and Config_Printer.

Settings are typed Pydantic fields named after the lower-cased environment variable.
``parse_config`` builds Settings from a mapping (env or .env contents) and raises
``ConfigError`` naming every invalid variable. ``print_config`` emits ``KEY=value``
lines, masking secrets as ``****`` unless ``masked=False`` (used for round trips).
"""

from __future__ import annotations

import base64
import binascii
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError, ValidationInfo, field_validator

MASK = "****"
SECRET_KEYS = frozenset({"NEXUS_API_KEY", "NEXUS_API_URL", "WEBHOOK_URL", "ADAPTION_API_KEY", "ADAPTION_MODEL"})
DEFAULT_SANDBOX_ORIGINS = ("https://vtrsharvin-sj.github.io", "http://localhost:5173")


class ConfigError(ValueError):
    """Invalid configuration. ``errors`` maps variable name to message."""

    def __init__(self, errors: dict[str, str]):
        self.errors = dict(errors)
        super().__init__("; ".join(f"{k}: {v}" for k, v in self.errors.items()))

    @property
    def variables(self) -> list[str]:
        return list(self.errors)


def derive_clerk_issuer(publishable_key: str | None) -> str | None:
    """Decode a Clerk publishable key (pk_test_/pk_live_ + base64 of ``domain$``)."""
    if not publishable_key:
        return None
    key = publishable_key.strip()
    for prefix in ("pk_test_", "pk_live_"):
        if key.startswith(prefix):
            key = key[len(prefix):]
            break
    else:
        return None
    try:
        padded = key + "=" * (-len(key) % 4)
        decoded = base64.b64decode(padded, validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None
    decoded = decoded.rstrip("$").strip()
    return decoded or None


class Settings(BaseModel):
    model_config = ConfigDict(extra="ignore", validate_assignment=True)

    # LLM (secrets). Missing credentials mean rule-based mode.
    nexus_api_key: str | None = None
    nexus_api_url: str | None = None
    nexus_model: str | None = None

    # Public Sentinel Lab sandbox proxy (Adaption API). Off by default; the key stays server-side.
    adaption_api_key: str | None = None
    adaption_model: str | None = None
    sandbox_enabled: bool = False
    sandbox_allowed_origins: list[str] = Field(default_factory=lambda: list(DEFAULT_SANDBOX_ORIGINS))
    sandbox_rate_per_minute: int = Field(6, ge=1, le=600)
    sandbox_daily_cap: int = Field(500, ge=1)

    # Authentication
    vite_clerk_publishable_key: str | None = None
    clerk_issuer_domain: str | None = None
    allowed_operators: list[str] = Field(default_factory=list)
    public_read_only: bool = False

    # Predictor
    predict_horizon_minutes: int = Field(10, gt=0)
    predict_window: int = Field(60, gt=0)

    # Autoscaler
    scale_up_cpu: float = Field(70, ge=0, le=100)
    scale_down_cpu: float = Field(20, ge=0, le=100)
    scale_sustain_seconds: int = Field(60, ge=0)
    min_replicas: int = Field(1, ge=1)
    max_replicas: int = Field(3, ge=1)

    # Cost optimizer
    overprovision_peak_fraction: float = Field(0.3, ge=0, le=1)

    # SLO engine
    slo_availability: float = Field(99.5, gt=0, le=100)
    slo_p95_ms: float = Field(500, gt=0)
    burn_rate_alert: float = Field(2.0, gt=0)
    # Short confirmation window of the burn-rate alert (seconds): the alert is active only while
    # BOTH the long window and this short window burn faster than burn_rate_alert.
    slo_short_window_seconds: float = Field(300.0, gt=0)
    # The error budget is reported as "low" below this percentage of the budget remaining.
    slo_budget_low_pct: float = Field(25.0, ge=0, le=100)

    # Notifier (secret)
    webhook_url: str | None = None

    # Business value
    cost_per_minute: float = Field(100, ge=0)
    manual_baseline_seconds: float = Field(900, ge=0)

    # Collection and detection
    collect_interval: int = Field(5, ge=1, le=60)
    retention_hours: int = Field(24, gt=0)
    zscore_threshold: float = Field(3.0, gt=0)
    ewma_band: float = Field(0.5, gt=0)

    # Recovery
    stabilization_seconds: int = Field(30, ge=0)
    retry_limit: int = Field(3, ge=0)
    approval_timeout_seconds: int = Field(600, gt=0)
    rate_limit_actions: int = Field(5, gt=0)
    rate_limit_window: int = Field(300, gt=0)
    cool_down_seconds: int = Field(60, ge=0)
    dry_run: bool = False
    dry_run_toggle_enabled: bool = True

    # Demo
    load_rate_rps: float = Field(20, ge=0)

    @field_validator(
        "nexus_api_key", "nexus_api_url", "nexus_model", "vite_clerk_publishable_key",
        "clerk_issuer_domain", "webhook_url", "adaption_api_key", "adaption_model", mode="before",
    )
    @classmethod
    def _blank_is_none(cls, v: Any) -> Any:
        if isinstance(v, str):
            v = v.strip()
            return v or None
        return v

    @field_validator("allowed_operators", mode="before")
    @classmethod
    def _split_operators(cls, v: Any) -> Any:
        if v is None:
            return []
        if isinstance(v, str):
            return [p.strip() for p in v.split(",") if p.strip()]
        return v

    @field_validator("sandbox_allowed_origins", mode="before")
    @classmethod
    def _sandbox_origins(cls, v: Any) -> Any:
        """Comma list of exact origins; blank means the defaults, ``*`` is refused."""
        if v is None:
            return list(DEFAULT_SANDBOX_ORIGINS)
        if isinstance(v, str):
            v = [p for p in v.split(",")]
        if not isinstance(v, (list, tuple)):
            return v
        origins = [str(p).strip().rstrip("/") for p in v if str(p).strip()]
        if any("*" in o for o in origins):
            raise ValueError("wildcard origins are not allowed")
        return origins or list(DEFAULT_SANDBOX_ORIGINS)

    @field_validator("max_replicas")
    @classmethod
    def _max_ge_min(cls, v: int, info: ValidationInfo) -> int:
        lo = info.data.get("min_replicas")
        if lo is not None and v < lo:
            raise ValueError("must be greater than or equal to MIN_REPLICAS")
        return v

    @property
    def clerk_issuer(self) -> str | None:
        """Override if set, otherwise decoded from the publishable key."""
        return self.clerk_issuer_domain or derive_clerk_issuer(self.vite_clerk_publishable_key)

    @property
    def rule_based_mode(self) -> bool:
        """True when LLM credentials (key or URL) are missing."""
        return not (self.nexus_api_key and self.nexus_api_url)


_FIELD_BY_ENV = {name.upper(): name for name in Settings.model_fields}
ENV_KEYS = tuple(_FIELD_BY_ENV)


def parse_env_file(text: str) -> dict[str, str]:
    """Parse .env text: KEY=value lines, ``#`` comments, optional quotes and ``export``."""
    out: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        out[key.strip()] = value
    return out


def parse_config(values: Mapping[str, str]) -> Settings:
    """Build Settings from KEY->string values. Raises ConfigError naming bad variables."""
    raw = {_FIELD_BY_ENV[k]: v for k, v in values.items() if k in _FIELD_BY_ENV}
    # Blank values mean "use the default" for non-string fields.
    str_fields = {
        n for n, f in Settings.model_fields.items() if f.annotation in (str | None, list[str])
    }
    raw = {k: v for k, v in raw.items() if k in str_fields or str(v).strip() != ""}
    try:
        return Settings.model_validate(raw)
    except ValidationError as exc:
        errors: dict[str, str] = {}
        for err in exc.errors():
            loc = err["loc"][0] if err["loc"] else None
            name = str(loc).upper() if loc is not None else "CONFIG"
            errors.setdefault(name, err["msg"])
        raise ConfigError(errors) from None


def load_settings(env_file: str | os.PathLike[str] | None = ".env",
                  env: Mapping[str, str] | None = None) -> Settings:
    """Load Settings from an optional .env file overlaid by the process environment."""
    merged: dict[str, str] = {}
    if env_file is not None and Path(env_file).is_file():
        merged.update(parse_env_file(Path(env_file).read_text(encoding="utf-8")))
    merged.update(os.environ if env is None else env)
    return parse_config(merged)


def _format(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list):
        return ",".join(value)
    return str(value)


def print_config(settings: Settings, masked: bool = True) -> str:
    """Emit KEY=value lines. Set secrets print as ``****`` when masked."""
    lines = []
    for name in Settings.model_fields:
        key = name.upper()
        text = _format(getattr(settings, name))
        if masked and key in SECRET_KEYS and text:
            text = MASK
        lines.append(f"{key}={text}")
    return "\n".join(lines) + "\n"
