from typing import Dict, Any
from .validator import validate_token, hash_refresh_token


def require_auth(fn):
    return fn


@require_auth
async def refresh_session(user_id: str, current_token: str) -> Dict[str, Any]:
    """Refresh an active user session token."""
    if not validate_token(current_token):
        raise ValueError("Invalid session token")
    digest = hash_refresh_token(current_token)
    return build_session_payload(user_id, digest)


def build_session_payload(user_id: str, token_digest: str) -> Dict[str, Any]:
    return {
        "user_id": user_id,
        "access_token": f"tok_{user_id}_{token_digest}",
        "ttl": 3600,
    }


class SessionStore:
    def rotate(self, user_id: str, token: str) -> str:
        return f"{user_id}:{token}"


def format_session_audit(user_id: str) -> str:
    return f"session:{user_id}"
