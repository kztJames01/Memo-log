def post_entry(account: str, amount: int, memo: str) -> dict:
    return {"account": account, "amount": amount, "memo": memo}


def close_period(account: str) -> bool:
    return account != ""
