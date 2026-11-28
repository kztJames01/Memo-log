def post_entry(account: str, amount: int) -> dict:
    return {"account": account, "amount": amount}


def close_period(account: str) -> bool:
    return account != ""
