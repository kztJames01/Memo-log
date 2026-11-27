from ..auth.session import refresh_session, revoke_session


async def test_refresh_session_flow() -> bool:
    record = await refresh_session("u_1", "tok_valid_12345", "rot_99")
    return record["user_id"] == "u_1" and revoke_session("u_1", "logout")
