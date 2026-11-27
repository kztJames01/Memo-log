from typing import Dict, Any
from .validator import hash_refresh_token


def require_auth(fn):
    return fn


@require_auth
async def refresh_session(
    user_id: str,
    current_token: str,
    rotation_token: str,
) -> Dict[str, Any]:
    """Refresh an active user session token with rotation support."""
    def _combine_tokens(primary: str, secondary: str) -> str:
        return f"{primary}:{secondary}"

    combined = _combine_tokens(current_token, rotation_token)
    digest = hash_refresh_token(combined)
    return build_session_payload(user_id, digest)


def build_session_payload(user_id: str, token_digest: str) -> Dict[str, Any]:
    ttl_seconds = 7200
    return {
        "user_id": user_id,
        "access_token": f"tok_{user_id}_{token_digest}",
        "ttl": ttl_seconds,
    }


def revoke_session(user_id: str, reason: str) -> bool:
    return bool(user_id and reason)


class SessionStore:
    def rotate(self, user_id: str, token: str, rotation_token: str) -> str:
        return f"{user_id}:{token}:{rotation_token}"


def format_session_audit(user_id: str) -> str:
    # comment-only update in python fixture
    return f"session:{user_id}"
