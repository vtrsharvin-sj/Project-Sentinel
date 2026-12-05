"""Tests for Clerk token verification and auth dependencies (Requirements 11.2-11.6)."""

from __future__ import annotations

import json

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from hypothesis import HealthCheck, given, settings as hsettings, strategies as st
from jwt.algorithms import RSAAlgorithm

from sentinel.auth import ClerkVerifier, make_dependencies
from sentinel.config import Settings

DOMAIN = "clerk.example.test"
ISSUER = f"https://{DOMAIN}"
NOW = 1_800_000_000.0

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _jwks(key, kid="k1"):
    jwk = json.loads(RSAAlgorithm.to_jwk(key.public_key()))
    jwk.update(kid=kid, use="sig", alg="RS256")
    return {"keys": [jwk]}


def make_token(key=KEY, kid="k1", **overrides):
    claims = {"sub": "user_1", "email": "a@example.com", "iss": ISSUER,
              "exp": NOW + 600, "nbf": NOW - 10}
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, key, algorithm="RS256", headers={"kid": kid})


def build(allowed=None, public=False, issuer=DOMAIN):
    settings = Settings(clerk_issuer_domain=issuer, allowed_operators=allowed or [],
                        public_read_only=public)
    fetches = []

    def fetcher(url):
        fetches.append(url)
        return _jwks(KEY)

    verifier = ClerkVerifier(settings, jwks_fetcher=fetcher, clock=lambda: NOW)
    deps = make_dependencies(settings, verifier)
    app = FastAPI()
    state = {"writes": 0}

    @app.get("/read")
    def read(op=Depends(deps.optional_operator)):
        return {"sub": op.sub if op else None}

    @app.post("/write")
    def write(op=Depends(deps.get_operator)):
        state["writes"] += 1
        return {"sub": op.sub}

    return TestClient(app), state, fetches


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def test_valid_token_returns_operator_and_fetches_jwks_once():
    client, state, fetches = build()
    for _ in range(2):
        r = client.post("/write", headers=bearer(make_token()))
        assert r.status_code == 200 and r.json() == {"sub": "user_1"}
    assert fetches == [f"{ISSUER}/.well-known/jwks.json"]
    assert state["writes"] == 2


def test_verifier_extracts_identity():
    verifier = ClerkVerifier(Settings(clerk_issuer_domain=DOMAIN),
                             jwks_fetcher=lambda u: _jwks(KEY), clock=lambda: NOW)
    op = verifier.verify(make_token())
    assert (op.sub, op.email) == ("user_1", "a@example.com")
    assert verifier.verify(make_token(email=None)).email is None


@pytest.mark.parametrize("token_factory", [
    lambda: make_token(exp=NOW - 3600),
    lambda: make_token(iss="https://evil.example.test"),
    lambda: make_token(key=OTHER_KEY),
    lambda: make_token(nbf=NOW + 3600),
    lambda: make_token(kid="unknown"),
    lambda: jwt.encode({"sub": "u", "iss": ISSUER, "exp": NOW + 600}, None, algorithm="none"),
    lambda: jwt.encode({"sub": "u", "iss": ISSUER, "exp": NOW + 600}, "x" * 64,
                       algorithm="HS256", headers={"kid": "k1"}),
    lambda: "not.a.jwt",
])
def test_bad_tokens_rejected_with_401(token_factory):
    client, state, _ = build()
    r = client.post("/write", headers=bearer(token_factory()))
    assert r.status_code == 401
    assert r.headers["www-authenticate"] == "Bearer"
    assert state["writes"] == 0


def test_missing_and_malformed_header():
    client, state, _ = build()
    assert client.post("/write").status_code == 401
    r = client.post("/write", headers={"Authorization": "Basic abc"})
    assert r.status_code == 401 and r.headers["www-authenticate"] == "Bearer"
    assert state["writes"] == 0


def test_small_leeway_allows_just_expired():
    client, _, _ = build()
    assert client.post("/write", headers=bearer(make_token(exp=NOW - 5))).status_code == 200


def test_not_allowed_operator_gets_403_and_allowed_by_sub_or_email():
    client, state, _ = build(allowed=["boss@example.com"])
    assert client.post("/write", headers=bearer(make_token())).status_code == 403
    assert state["writes"] == 0
    assert client.post("/write", headers=bearer(make_token(email="Boss@Example.com"))).status_code == 200
    client2, _, _ = build(allowed=["user_1"])
    assert client2.post("/write", headers=bearer(make_token())).status_code == 200


def test_v2_payload_without_email_or_azp_is_accepted():
    s = Settings(clerk_issuer_domain=DOMAIN)
    v = ClerkVerifier(s, jwks_fetcher=lambda u: _jwks(KEY), clock=lambda: NOW)
    claims = {"sub": "user_v2", "iss": ISSUER, "exp": NOW + 600, "nbf": NOW - 10,
              "v": 2, "sid": "sess_1", "fea": "o:admin", "sts": "active"}
    token = jwt.encode(claims, KEY, algorithm="RS256", headers={"kid": "k1"})
    op = v.verify(token)
    assert (op.sub, op.email) == ("user_v2", None)
    assert v.verify(make_token(email=None, primary_email_address="x@example.com")).email == "x@example.com"


def test_azp_check():
    s = Settings(clerk_issuer_domain=DOMAIN)
    v = ClerkVerifier(s, jwks_fetcher=lambda u: _jwks(KEY), clock=lambda: NOW,
                      authorized_parties=["https://app.example.test"])
    assert v.verify(make_token(azp="https://app.example.test")).sub == "user_1"
    with pytest.raises(Exception):
        v.verify(make_token(azp="https://other.example.test"))


def test_jwks_refetch_once_on_unknown_kid_and_ttl():
    calls = []
    now = [NOW]
    current = {"doc": _jwks(KEY, "old")}

    def fetcher(url):
        calls.append(url)
        return current["doc"]

    v = ClerkVerifier(Settings(clerk_issuer_domain=DOMAIN), jwks_fetcher=fetcher,
                      clock=lambda: now[0])
    v.verify(make_token(kid="old"))
    current["doc"] = _jwks(KEY, "new")  # key rotation
    v.verify(make_token(kid="new"))
    assert len(calls) == 2
    now[0] = NOW + 4000  # past TTL; tokens must still be valid at that time
    v.verify(make_token(kid="new", exp=NOW + 5000))
    assert len(calls) == 3


def test_not_configured_is_never_open():
    client, state, _ = build(issuer=None)
    assert client.post("/write", headers=bearer(make_token())).status_code == 401
    assert client.get("/read").status_code == 401
    assert state["writes"] == 0


def test_public_read_only_allows_get_without_token_but_not_writes():
    client, state, _ = build(public=True)
    r = client.get("/read")
    assert r.status_code == 200 and r.json() == {"sub": None}
    assert client.post("/write").status_code == 401
    assert state["writes"] == 0
    assert client.get("/read", headers=bearer("garbage")).status_code == 401
    assert client.get("/read", headers=bearer(make_token())).json() == {"sub": "user_1"}


def test_read_requires_token_when_not_public():
    client, _, _ = build(public=False)
    assert client.get("/read").status_code == 401


def test_websocket_token_extraction():
    from sentinel.auth import websocket_token
    assert websocket_token({"token": "abc"}) == "abc"
    assert websocket_token({}) is None
    assert websocket_token({"token": ""}) is None


# Feature: project-sentinel, Property 23: Authentication required
# **Validates: Requirements 11.2, 11.3, 11.4**
_CLIENT, _STATE, _ = build()


@st.composite
def invalid_credentials(draw):
    kind = draw(st.sampled_from(["missing", "garbage", "expired", "scheme", "wrongkey"]))
    if kind == "missing":
        return {}
    if kind == "garbage":
        text = draw(st.text(alphabet=st.characters(min_codepoint=33, max_codepoint=126),
                            min_size=0, max_size=200))
        return bearer(text) if text else {}
    if kind == "expired":
        return bearer(make_token(exp=NOW - draw(st.integers(min_value=3600, max_value=10**7))))
    if kind == "wrongkey":
        return bearer(make_token(key=OTHER_KEY, sub=draw(st.text(min_size=1, max_size=10))))
    return {"Authorization": draw(st.sampled_from(["Basic", "Token", "bearer1"])) + " "
            + make_token()}


@hsettings(max_examples=100, deadline=None,
           suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(headers=invalid_credentials())
def test_property_23_invalid_credentials_return_401_and_change_nothing(headers):
    before = _STATE["writes"]
    r = _CLIENT.post("/write", headers=headers)
    assert r.status_code == 401
    assert _STATE["writes"] == before
