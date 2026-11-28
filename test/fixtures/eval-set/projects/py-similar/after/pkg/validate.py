def validate_token(token: str) -> bool:
    return token.startswith("tok_") and len(token) > 8


def validate_token_sync(token: str) -> bool:
    return len(token) > 8


def validate_token_expiry(token: str, now: int) -> bool:
    issued_at = int(token.split("_")[1]) if "_" in token else 0
    return now - issued_at < 3600


def invalidate_token_cache() -> int:
    return 0
