"""API routes for organization domain reputation, spam-risk checks, and per-user daily email quotas."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.api.auth import authorize_org_member
from app.core.arq_config import enqueue_arq_job
from app.domain.reputation.reputation_service import (
    check_and_persist_org_reputation,
    get_user_quota_summary,
    is_org_founder_not_invited,
)

logger = logging.getLogger(__name__)

router = APIRouter()


class InitialReputationRequest(BaseModel):
    token: str
    org_id: str


class UserQuotaRequest(BaseModel):
    token: str
    org_id: str
    target_user_id: str | None = None


async def _fallback_inline_reputation(org_id: str, founder_initial: bool = True) -> None:
    try:
        await check_and_persist_org_reputation(org_id, founder_initial=founder_initial)
    except Exception as exc:
        logger.warning("[ROUTE /reputation] Inline reputation check error for org %s: %s", org_id, exc)


@router.post("/reputation/check-initial", status_code=202)
async def trigger_founder_initial_reputation(body: InitialReputationRequest):
    """Trigger the first-time domain reputation check when a founder registers an org (never for invited members)."""
    user_id = await authorize_org_member(body.token, body.org_id, require_verified=False)

    is_founder = await is_org_founder_not_invited(body.org_id, user_id)
    if not is_founder:
        return {
            "status": "skipped_member",
            "checked": False,
            "message": "Initial reputation check runs only on founder organization registration.",
        }

    job_id = await enqueue_arq_job(
        "check_org_reputation_arq_task",
        body.org_id,
        True,
    )
    if job_id is None:
        job_id = f"inline-reputation-{body.org_id}"
        asyncio.create_task(_fallback_inline_reputation(body.org_id, founder_initial=True))

    return {
        "status": "queued",
        "queued": True,
        "job_id": job_id,
        "org_id": body.org_id,
    }


@router.post("/reputation/quota")
async def read_user_email_quota(body: UserQuotaRequest):
    """Return the authenticated user's (or inspected teammate's) remaining daily sends and org spam-risk score."""
    auth_user_id = await authorize_org_member(body.token, body.org_id, require_verified=False)
    effective_user_id = body.target_user_id.strip() if body.target_user_id and body.target_user_id.strip() else auth_user_id

    if effective_user_id != auth_user_id:
        caller_is_founder = await is_org_founder_not_invited(body.org_id, auth_user_id)
        if not caller_is_founder:
            raise HTTPException(
                status_code=403,
                detail="Only organization founders can inspect another member's email quota.",
            )

    return await get_user_quota_summary(org_id=body.org_id, user_id=effective_user_id)


__all__ = ["router"]
