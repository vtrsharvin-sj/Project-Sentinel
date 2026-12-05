import json

import pytest

from sentinel.report import (
    PlanResponse,
    ReportParseError,
    RootCauseReport,
    parse_plan,
    parse_report,
    print_plan,
    print_report,
)
from sentinel.models import RootCauseReport as ModelsReport

VALID = {
    "root_cause": "orders-api leaks memory {really}",
    "category": "memory_exhaustion",
    "affected_service": "orders-api",
    "confidence": 0.8,
    "evidence": ["m:123", "l:456", "e:7"],
    "recommended_action_type": "restart",
}


def test_single_definition():
    assert ModelsReport is RootCauseReport


def test_plain_json():
    r = parse_report(json.dumps(VALID))
    assert r.affected_service == "orders-api"


def test_code_fence_and_prose():
    text = "Here you go:\n```json\n" + json.dumps(VALID, indent=2) + "\n```\nHope {this} helps"
    assert parse_report(text).root_cause == VALID["root_cause"]


def test_first_object_wins():
    other = dict(VALID, root_cause="second")
    r = parse_report("x " + json.dumps(VALID) + " y " + json.dumps(other))
    assert r.root_cause == VALID["root_cause"]


def test_skips_broken_braces_before_object():
    assert parse_report("{oops " + json.dumps(VALID)).confidence == 0.8


def test_no_json():
    with pytest.raises(ReportParseError, match="no valid JSON"):
        parse_report("nothing here")
    with pytest.raises(ReportParseError):
        parse_report("")


@pytest.mark.parametrize(
    "patch",
    [
        {"confidence": 1.5},
        {"confidence": True},
        {"category": "bogus"},
        {"recommended_action_type": "reboot"},
        {"evidence": ["x:1"]},
    ],
)
def test_schema_violations(patch):
    with pytest.raises(ReportParseError):
        parse_report(json.dumps(dict(VALID, **patch)))


def test_missing_field_names_field():
    d = dict(VALID)
    del d["root_cause"]
    with pytest.raises(ReportParseError, match="root_cause"):
        parse_report(json.dumps(d))


def test_round_trip_and_key_order():
    r = parse_report(json.dumps(VALID))
    printed = print_report(r)
    assert list(json.loads(printed)) == list(VALID)
    assert parse_report(printed) == r


def test_plan_round_trip():
    text = 'Plan: {"action_type": "scale", "target": "orders-api", "reason": "cpu"} done'
    p = parse_plan(text)
    assert isinstance(p, PlanResponse)
    assert parse_plan(print_plan(p)) == p
    with pytest.raises(ReportParseError):
        parse_plan('{"action_type": "scale"}')
