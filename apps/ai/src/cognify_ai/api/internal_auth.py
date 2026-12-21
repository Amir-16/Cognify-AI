"""Authentication for /internal/v1/*: the short-lived JWT the NestJS API signs (guidelines §4.1).

The tenant comes ONLY from this verified token, never from a request body, path or header.
Without a configured secret every request is refused (fail closed).
"""

from dataclasses import dataclass
from typing import Annotated
from uuid import UUID

import jwt
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

ISSUER = "cognify-api"
AUDIENCE = "cognify-ai"
ALGORITHM = "HS256"
MAX_LIFETIME_S = 120  # the API signs 60 s tokens; anything claiming much longer is rejected

_bearer = HTTPBearer(auto_error=False)


@dataclass(frozen=True, slots=True)
class InternalCaller:
    user_id: UUID
    tenant_id: UUID
    request_id: str | None


def verify_internal_token(token: str, secret: str) -> InternalCaller:
    """Raises jwt.PyJWTError or ValueError for anything that is not a valid, fresh token."""
    claims = jwt.decode(
        token,
        secret,
        algorithms=[ALGORITHM],  # pinned: "alg: none" and RS/HS confusion are rejected
        issuer=ISSUER,
        audience=AUDIENCE,
        options={"require": ["exp", "iat", "sub", "tid"]},
    )
    if claims["exp"] - claims["iat"] > MAX_LIFETIME_S:
        raise ValueError("token lifetime too long")
    rid = claims.get("rid")
    return InternalCaller(
        user_id=UUID(str(claims["sub"])),
        tenant_id=UUID(str(claims["tid"])),
        request_id=rid if isinstance(rid, str) else None,
    )


def require_internal_caller(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> InternalCaller:
    secret = request.app.state.settings.internal_jwt_secret
    unauthorized = HTTPException(status_code=401, detail="Invalid or missing internal token.")
    if secret is None or credentials is None:
        raise unauthorized
    try:
        return verify_internal_token(credentials.credentials, secret.get_secret_value())
    except (jwt.PyJWTError, ValueError, KeyError) as exc:
        raise unauthorized from exc
