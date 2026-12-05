"""Report_Parser and Report_Printer for LLM responses."""
from __future__ import annotations

import json
import re
from enum import Enum
from typing import Any

from pydantic import BaseModel, Field, ValidationError, field_validator


class ReportParseError(ValueError):
    """Raised when an LLM response cannot be parsed into a valid object."""


class Category(str, Enum):
    cpu_saturation = "cpu_saturation"
    memory_exhaustion = "memory_exhaustion"
    latency = "latency"
    crash = "crash"
    dependency_failure = "dependency_failure"
    bad_deployment = "bad_deployment"
    unknown = "unknown"


class ActionType(str, Enum):
    restart = "restart"
    scale = "scale"
    rollback = "rollback"
    isolate = "isolate"


_EVIDENCE_RE = re.compile(r"^[mle]:\d+$")


def _reject_bool(v: Any) -> Any:
    if isinstance(v, bool):
        raise ValueError("must be a number, not a boolean")
    return v


class RootCauseReport(BaseModel):
    root_cause: str
    category: Category
    affected_service: str
    confidence: float = Field(ge=0.0, le=1.0)
    evidence: list[str]
    recommended_action_type: ActionType

    @field_validator("confidence", mode="before")
    @classmethod
    def _confidence_not_bool(cls, v: Any) -> Any:
        return _reject_bool(v)

    @field_validator("evidence")
    @classmethod
    def _evidence_ids(cls, v: list[str]) -> list[str]:
        for item in v:
            if not _EVIDENCE_RE.match(item):
                raise ValueError(f"invalid evidence id {item!r}; expected m:<id>, l:<id> or e:<id>")
        return v


class PlanResponse(BaseModel):
    action_type: ActionType
    target: str
    reason: str


def extract_first_json_object(text: str) -> dict[str, Any]:
    """Return the first complete JSON object found in text."""
    if not isinstance(text, str) or not text.strip():
        raise ReportParseError("no JSON object found: response is empty")
    decoder = json.JSONDecoder()
    pos = text.find("{")
    while pos != -1:
        try:
            obj, _ = decoder.raw_decode(text, pos)
        except json.JSONDecodeError:
            obj = None
        if isinstance(obj, dict):
            return obj
        pos = text.find("{", pos + 1)
    raise ReportParseError("no valid JSON object found in response")


def _format_errors(exc: ValidationError) -> str:
    parts = []
    for err in exc.errors():
        loc = ".".join(str(p) for p in err["loc"]) or "<root>"
        parts.append(f"{loc}: {err['msg']}")
    return "; ".join(parts)


def _parse(text: str, model: type[BaseModel], label: str):
    obj = extract_first_json_object(text)
    try:
        return model.model_validate(obj)
    except ValidationError as exc:
        raise ReportParseError(f"invalid {label}: {_format_errors(exc)}") from exc


def _print(obj: BaseModel) -> str:
    return json.dumps(obj.model_dump(mode="json"), ensure_ascii=False)


def parse_report(text: str) -> RootCauseReport:
    return _parse(text, RootCauseReport, "root cause report")


def print_report(report: RootCauseReport) -> str:
    return _print(report)


def parse_plan(text: str) -> PlanResponse:
    return _parse(text, PlanResponse, "plan")


def print_plan(plan: PlanResponse) -> str:
    return _print(plan)
