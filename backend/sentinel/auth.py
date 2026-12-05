"""Clerk token verification and FastAPI auth dependencies.

``ClerkVerifier`` validates RS256 Clerk session JWTs against the issuer's JWKS.
``make_dependencies`` builds the FastAPI dependencies (``get_operator``,
``optional_operator``) and the WebSocket token extractor. Protected endpoints are
never open by default: with no Clerk issuer configured they return 401.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable, Collection
from dataclasses import dataclass
from typing import Any

import httpx
import jwt
from fastapi import HTTPException, Request
from jwt.algorithms import RSAAlgorithm

from sentinel.config import Settings

JWKS_TTL_SECONDS = 3600.0
LEEWAY_SECONDS = 10.0

JwksFetcher = Callable[[str], dict[str, Any]]


class AuthError(Exception):
    """Authentication or authorization failure carrying an HTTP status."""

    def __init__(self, status_code: int, detail: str):
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


@dataclass(frozen=True)
class Operator:
    sub: str
    email: str | None = None


def _default_fetcher(url: str) -> dict[str, Any]:
    resp = httpx.get(url, timeout=5.0)
    resp.raise_for_status()
    return resp.json()


_EMAIL_CLAIMS = ("email", "email_address", "primary_email_address", "primaryEmail")


def _email_from_claims(claims: dict[str, Any]) -> str | None:
    """Read the email from a v1 or v2 Clerk session token.

    Identity always comes from ``sub``. Session token v2 carries no email unless the
    instance adds it as a custom claim, so look in the common claim names, including
    a nested ``user`` object, and return None when absent.
    """
    sources = [claims]
    user = claims.get("user")
    if isinstance(user, dict):
        sources.append(user)
    for source in sources:
        for name in _EMAIL_CLAIMS:
            value = source.get(name)
            if isinstance(value, str) and value:
                return value
    return None


class ClerkVerifier:
    def __init__(
        self,
        settings: Settings,
        jwks_fetcher: JwksFetcher | None = None,
        clock: Callable[[], float] = time.time,
        authorized_parties: Collection[str] | None = None,
    ):
        self.settings = settings
        self._fetch = jwks_fetcher or _default_fetcher
        self._clock = clock
        self._azp = set(authorized_parties) if authorized_parties else None
        self._keys: dict[str, Any] = {}
        self._fetched_at: float | None = None

    @property
    def issuer(self) -> str | None:
        domain = self.settings.clerk_issuer
        if not domain:
            return None
        domain = domain.rstrip("/")
        return domain if domain.startswith("http") else f"https://{domain}"

    @property
    def configured(self) -> bool:
        return self.issuer is not None

    def _refresh(self) -> None:
        try:
            doc = self._fetch(f"{self.issuer}/.well-known/jwks.json")
            keys: dict[str, Any] = {}
            for jwk in doc.get("keys", []):
                if jwk.get("kty") == "RSA" and jwk.get("kid"):
                    keys[jwk["kid"]] = RSAAlgorithm.from_jwk(json.dumps(jwk))
        except Exception as exc:  # network, parse or format failure
            raise AuthError(401, "Unable to load signing keys") from exc
        self._keys = keys
        self._fetched_at = self._clock()

    def _key_for(self, kid: str) -> Any:
        now = self._clock()
        if self._fetched_at is None or now - self._fetched_at > JWKS_TTL_SECONDS:
            self._refresh()
        key = self._keys.get(kid)
        if key is None:  # unknown kid: refetch once (key rotation)
            self._refresh()
            key = self._keys.get(kid)
        if key is None:
            raise AuthError(401, "Unknown signing key")
        return key

    def verify(self, token: str) -> Operator:
        if not self.configured:
            raise AuthError(401, "Authentication is not configured")
        if not token:
            raise AuthError(401, "Missing token")
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError:
            raise AuthError(401, "Malformed token") from None
        if header.get("alg") != "RS256":
            raise AuthError(401, "Unsupported token algorithm")
        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            raise AuthError(401, "Malformed token")
        key = self._key_for(kid)
        try:
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],
                options={"verify_exp": False, "verify_nbf": False, "verify_iat": False,
                         "verify_aud": False, "verify_iss": False},
            )
        except jwt.PyJWTError:
            raise AuthError(401, "Invalid token") from None

        now = self._clock()
        exp, nbf = claims.get("exp"), claims.get("nbf")
        if not isinstance(exp, (int, float)) or isinstance(exp, bool):
            raise AuthError(401, "Invalid token")
        if now > exp + LEEWAY_SECONDS:
            raise AuthError(401, "Token expired")
        if nbf is not None:
            if not isinstance(nbf, (int, float)) or isinstance(nbf, bool):
                raise AuthError(401, "Invalid token")
            if now < nbf - LEEWAY_SECONDS:
                raise AuthError(401, "Token not yet valid")
        if claims.get("iss") != self.issuer:
            raise AuthError(401, "Invalid issuer")
        if self._azp is not None and claims.get("azp") not in self._azp:
            raise AuthError(401, "Invalid authorized party")
        sub = claims.get("sub")
        if not isinstance(sub, str) or not sub:
            raise AuthError(401, "Invalid token")
        return Operator(sub=sub, email=_email_from_claims(claims))


def is_allowed(operator: Operator, allowed: list[str]) -> bool:
    if not allowed:
        return True
    wanted = {a.strip().lower() for a in allowed}
    return operator.sub.lower() in wanted or (
        operator.email is not None and operator.email.lower() in wanted
    )


def bearer_token(authorization: str | None) -> str | None:
    """Extract the token from an ``Authorization: Bearer`` header, or None."""
    if not authorization:
        return None
    parts = authorization.split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    return parts[1]


def websocket_token(query_params: Any) -> str | None:
    """Extract the token from the WebSocket ``?token=`` query parameter."""
    value = query_params.get("token")
    return value or None


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


@dataclass
class AuthDependencies:
    get_operator: Callable[..., Operator]
    optional_operator: Callable[..., Operator | None]
    authenticate_token: Callable[[str | None], Operator]


def make_dependencies(settings: Settings, verifier: ClerkVerifier | None = None) -> AuthDependencies:
    verifier = verifier or ClerkVerifier(settings)

    def authenticate_token(token: str | None) -> Operator:
        """Verify a raw token (also used for WebSocket); raises HTTPException."""
        if token is None:
            raise _unauthorized("Missing or malformed Authorization header")
        try:
            operator = verifier.verify(token)
        except AuthError as exc:
            raise _unauthorized(exc.detail) from None
        if not is_allowed(operator, settings.allowed_operators):
            raise HTTPException(status_code=403, detail="Operator not allowed")
        return operator

    def get_operator(request: Request) -> Operator:
        return authenticate_token(bearer_token(request.headers.get("authorization")))

    def optional_operator(request: Request) -> Operator | None:
        has_header = request.headers.get("authorization") is not None
        if (settings.public_read_only and request.method in ("GET", "HEAD")
                and not has_header):
            return None
        return get_operator(request)

    return AuthDependencies(get_operator, optional_operator, authenticate_token)
