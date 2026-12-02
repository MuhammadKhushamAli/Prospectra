"""FastAPI guard enforcing that an organization's Domain DNS and Email/SMTP are both verified."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException

from app.domain.verification.reverify import (
    OrgVerificationHealth,
    get_org_verification_health_from_db,
)


async def require_org_verified(
    org_id: str,
    supabase: Any = None,
) -> OrgVerificationHealth:
    """Ensure both `verification_status == 'verified'` and `email_verification_status == 'verified'`.

    Raises HTTP 403 with a structured error detail dictionary if either check is unverified.
    """
    health = await get_org_verification_health_from_db(org_id=org_id, supabase=supabase)
    if not health.is_fully_verified:
        raise HTTPException(
            status_code=403,
            detail=health.to_error_detail(),
        )
    return health


__all__ = ["require_org_verified"]
