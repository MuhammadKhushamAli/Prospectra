"""Supabase token authentication and organization membership checks."""

from app.api.helpers.auth_helpers import extract_user_from_token, verify_org_membership
from app.api.helpers.verification_guard import require_org_verified
from app.services.supabase import get_supabase_client


async def authorize_org_member_with_email(
    token: str,
    org_id: str,
    *,
    require_verified: bool = False,
) -> tuple[str, str | None]:
    """Resolve the user and their email from a Supabase token and ensure they belong to the org."""
    supabase = await get_supabase_client()
    user_id, user_email = await extract_user_from_token(supabase, token)
    await verify_org_membership(supabase, user_id, org_id)
    if require_verified:
        await require_org_verified(org_id, supabase=supabase)
    return user_id, user_email


async def authorize_org_member(
    token: str,
    org_id: str,
    *,
    require_verified: bool = True,
) -> str:
    """Resolve the user from a Supabase token, ensure org membership, and enforce org verification."""
    user_id, _ = await authorize_org_member_with_email(
        token,
        org_id,
        require_verified=require_verified,
    )
    return user_id
