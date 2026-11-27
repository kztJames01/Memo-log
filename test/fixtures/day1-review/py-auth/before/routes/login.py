from ..auth.session import refresh_session


async def handle_token_refresh_route(user_id: str, token: str) -> dict:
    session = await refresh_session(user_id, token)
    return {"token": session["access_token"]}
