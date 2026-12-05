"""Core Pydantic models for Project Sentinel."""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, Field

from .report import RootCauseReport  # noqa: F401  (single authoritative definition)


class MetricSample(BaseModel):
    ts: float
    service: str
    metric: str
    value: float


class LogLine(BaseModel):
    ts: float
    service: str
    severity: str = "info"
    message: str = ""
    id: Optional[int] = None


class Alert(BaseModel):
    id: Optional[int] = None
    incident_id: Optional[int] = None
    service: str
    metric: str
    observed: float
    baseline: Optional[float] = None
    method: str = "zscore"
    state: str = "active"
    first_ts: float
    last_ts: float


class Incident(BaseModel):
    id: Optional[int] = None
    state: str = "detected"
    severity: int = 0
    rank: Optional[int] = None
    root_candidate: Optional[str] = None
    created_ts: float
    resolved_ts: Optional[float] = None
    ttr_seconds: Optional[float] = None
    alerts: list[Alert] = Field(default_factory=list)


class RecoveryAction(BaseModel):
    id: Optional[int] = None
    incident_id: Optional[int] = None
    type: str
    target: str
    reason: str = ""
    status: str = "planned"
    attempt: int = 1
    params: dict[str, Any] = Field(default_factory=dict)
    created_ts: Optional[float] = None


class ApprovalRequest(BaseModel):
    id: Optional[int] = None
    action_id: int
    status: str = "pending"
    operator: Optional[str] = None
    decided_ts: Optional[float] = None
    expires_ts: Optional[float] = None
    reason: Optional[str] = None
