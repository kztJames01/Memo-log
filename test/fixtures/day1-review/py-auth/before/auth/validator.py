def validate_token(token: str) -> bool:
    return token.startswith("tok_") and len(token) > 8


def hash_refresh_token(token: str) -> str:
    return token[:8]
