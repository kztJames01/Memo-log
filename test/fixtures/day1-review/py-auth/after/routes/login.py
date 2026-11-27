from ..auth.session import refresh_session
from ..auth import session as session_mod


async def handle_token_refresh_route(
    user_id: str,
    token: str,
    rotation_token: str,
) -> dict:
    session = await refresh_session(user_id, token, rotation_token)
    return {"token": session["access_token"]}


aliased_builder = session_mod.build_session_payload
