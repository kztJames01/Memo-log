from .ledger import post_entry


def rotate_session_keys(account: str) -> dict:
    return post_entry(account, 0, "rotated")
