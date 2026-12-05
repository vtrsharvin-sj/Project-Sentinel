import base64

import pytest

from sentinel.config import (
    ConfigError, Settings, derive_clerk_issuer, parse_config, parse_env_file, print_config,
)

DOMAIN = "stirred-werewolf-8929.clerk.accounts.dev"
KEY = "pk_test_" + base64.b64encode((DOMAIN + "$").encode()).decode()


def test_defaults():
    s = parse_config({})
    assert (s.collect_interval, s.scale_up_cpu, s.max_replicas, s.dry_run_toggle_enabled) == (5, 70, 3, True)
    assert s.allowed_operators == [] and s.public_read_only is False


def test_missing_llm_credentials_is_rule_based():
    assert parse_config({}).rule_based_mode
    assert parse_config({"NEXUS_API_KEY": "k"}).rule_based_mode
    assert not parse_config({"NEXUS_API_KEY": "k", "NEXUS_API_URL": "http://x"}).rule_based_mode


def test_clerk_issuer_derived_and_overridden():
    assert derive_clerk_issuer(KEY) == DOMAIN
    assert derive_clerk_issuer(KEY.replace("pk_test_", "pk_live_")) == DOMAIN
    assert derive_clerk_issuer("garbage") is None
    assert parse_config({"VITE_CLERK_PUBLISHABLE_KEY": KEY}).clerk_issuer == DOMAIN
    s = parse_config({"VITE_CLERK_PUBLISHABLE_KEY": KEY, "CLERK_ISSUER_DOMAIN": "other.example"})
    assert s.clerk_issuer == "other.example"


@pytest.mark.parametrize("var,val", [
    ("COLLECT_INTERVAL", "0"), ("COLLECT_INTERVAL", "61"), ("COLLECT_INTERVAL", "abc"),
    ("DRY_RUN", "maybe"), ("SCALE_UP_CPU", "x"),
])
def test_invalid_variable_named_in_error(var, val):
    with pytest.raises(ConfigError) as ei:
        parse_config({var: val})
    assert var in ei.value.errors


def test_max_replicas_below_min():
    with pytest.raises(ConfigError) as ei:
        parse_config({"MIN_REPLICAS": "3", "MAX_REPLICAS": "2"})
    assert "MAX_REPLICAS" in ei.value.errors


def test_printer_masks_secrets():
    s = parse_config({"NEXUS_API_KEY": "sekret", "NEXUS_API_URL": "http://h", "WEBHOOK_URL": "http://w"})
    out = print_config(s)
    assert "sekret" not in out and "NEXUS_API_KEY=****" in out and "WEBHOOK_URL=****" in out
    assert "NEXUS_API_KEY=sekret" in print_config(s, masked=False)


def test_round_trip():
    s = parse_config({
        "NEXUS_API_KEY": "k", "NEXUS_API_URL": "http://h", "ALLOWED_OPERATORS": "a@x.com, user_1",
        "VITE_CLERK_PUBLISHABLE_KEY": KEY, "DRY_RUN": "true", "ZSCORE_THRESHOLD": "2.5",
    })
    text = print_config(s, masked=False)
    assert parse_config(parse_env_file(text)) == s
    assert parse_config(parse_env_file(print_config(Settings(), masked=False))) == Settings()


def test_sandbox_defaults_are_off_and_safe():
    s = parse_config({})
    assert s.sandbox_enabled is False and s.adaption_api_key is None and s.adaption_model is None
    assert s.sandbox_rate_per_minute == 6 and s.sandbox_daily_cap == 500
    assert s.sandbox_allowed_origins == ["https://vtrsharvin-sj.github.io", "http://localhost:5173"]


def test_sandbox_variables_are_parsed():
    s = parse_config({
        "ADAPTION_API_KEY": " fake-key ", "ADAPTION_MODEL": "m/x", "SANDBOX_ENABLED": "true",
        "SANDBOX_ALLOWED_ORIGINS": "https://a.example/, http://b.example:8080 ,", "SANDBOX_RATE_PER_MINUTE": "12",
        "SANDBOX_DAILY_CAP": "40",
    })
    assert (s.adaption_api_key, s.adaption_model, s.sandbox_enabled) == ("fake-key", "m/x", True)
    assert s.sandbox_allowed_origins == ["https://a.example", "http://b.example:8080"]
    assert (s.sandbox_rate_per_minute, s.sandbox_daily_cap) == (12, 40)
    assert parse_config({"ADAPTION_API_KEY": "  ", "SANDBOX_RATE_PER_MINUTE": ""}).adaption_api_key is None


@pytest.mark.parametrize("var,val", [
    ("SANDBOX_RATE_PER_MINUTE", "0"), ("SANDBOX_RATE_PER_MINUTE", "601"), ("SANDBOX_RATE_PER_MINUTE", "x"),
    ("SANDBOX_DAILY_CAP", "0"), ("SANDBOX_ENABLED", "maybe"), ("SANDBOX_ALLOWED_ORIGINS", "https://a.example,*"),
])
def test_invalid_sandbox_variable_named_in_error(var, val):
    with pytest.raises(ConfigError) as ei:
        parse_config({var: val})
    assert var in ei.value.errors


def test_printer_masks_adaption_key_and_model_and_round_trips():
    s = parse_config({"ADAPTION_API_KEY": "fake-adaption-key", "ADAPTION_MODEL": "vendor/model-1",
                      "SANDBOX_ENABLED": "true", "SANDBOX_ALLOWED_ORIGINS": "https://a.example,http://b.example"})
    out = print_config(s)
    assert "fake-adaption-key" not in out and "vendor/model-1" not in out
    assert "ADAPTION_API_KEY=****" in out and "ADAPTION_MODEL=****" in out
    assert "SANDBOX_ALLOWED_ORIGINS=https://a.example,http://b.example" in out
    assert parse_config(parse_env_file(print_config(s, masked=False))) == s
