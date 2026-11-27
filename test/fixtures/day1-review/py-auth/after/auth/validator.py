def validate_token(token: str) -> bool:
    # comment-only clarification: checks tok_ prefix
    return token.startswith("tok_") and len(token) > 8


def hash_refresh_token(token: str) -> str:
    return token[:8]
