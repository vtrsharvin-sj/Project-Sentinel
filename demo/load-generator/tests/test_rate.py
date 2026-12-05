import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from app.loadgen import RateScheduler, validate_rate, pick_request  # noqa: E402
import random  # noqa: E402


def simulate(sched: RateScheduler, start: float, duration: float) -> int:
    """Count sends in a window, assuming the loop wakes exactly on schedule."""
    now, n = start, 0
    while now < start + duration:
        now += sched.next_delay(now)
        if now < start + duration:
            n += 1
    return n


def test_default_rate_sends_about_20_per_second():
    assert abs(simulate(RateScheduler(20, 0.0), 0.0, 10.0) - 200) <= 1


def test_rate_change_takes_effect_immediately():
    s = RateScheduler(10, 0.0)
    assert abs(simulate(s, 0.0, 5.0) - 50) <= 1
    s.set_rate(40, 5.0)
    assert abs(simulate(s, 5.0, 5.0) - 200) <= 1


def test_zero_rate_pauses_and_long_stall_does_not_burst():
    assert RateScheduler(0, 0.0).next_delay(1.0) > 0
    s = RateScheduler(20, 0.0)
    s.next_delay(100.0)  # stalled 100 s: schedule resets
    assert s.next_delay(100.0) > 0 or s.next_delay(100.0) > 0


@pytest.mark.parametrize("bad", [-1, "abc", None, True, float("nan"), 1e9])
def test_invalid_rates_rejected(bad):
    with pytest.raises(ValueError):
        validate_rate(bad)


def test_request_mix_covers_all_endpoints():
    rng = random.Random(1)
    seen = {(m, p.rstrip("0123456789")) for m, p, _ in (pick_request(rng, []) for _ in range(300))}
    assert seen == {("GET", "/api/orders"), ("GET", "/api/orders/"), ("POST", "/api/orders")}
