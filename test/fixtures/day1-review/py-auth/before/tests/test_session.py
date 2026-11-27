from ..auth.session import refresh_session


async def test_refresh_session_flow() -> bool:
    record = await refresh_session("u_1", "tok_valid_12345")
    return record["user_id"] == "u_1"
