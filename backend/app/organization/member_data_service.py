"""Domain service for privacy-preserving teammate summary counts, daily limits, and targeted country."""

from __future__ import annotations

from typing import Any, Dict, List

from fastapi import HTTPException

from app.domain.reputation.reputation_service import get_user_quota_summary
from app.organization.helpers.members_db_helpers import (
    fetch_member_by_user_id,
    fetch_org_owner_id,
)
from app.organization.models import ActorContext, OrgMemberSummaryRecord
from app.organization.policies import can_view_teammate_data
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import (
    COMPANIES_TABLE,
    EMAILS_TABLE,
    USER_PROFILES_TABLE,
)


async def get_member_activity_summary(
    actor: ActorContext,
    target_user_id: str,
) -> OrgMemberSummaryRecord:
    """Return ONLY aggregated counts, daily send limit, and targeted country for a teammate.

    Strictly forbids returning company descriptions, company lists, or email contents.
    Enforces:
      - Members -> 403
      - Non-owner founders -> can view ONLY members (403 for other founders/owner)
      - Owner -> can view founders and members
    """
    supabase = await get_supabase_client()
    target_member = await fetch_member_by_user_id(supabase, actor.org_id, target_user_id)
    if not target_member:
        raise HTTPException(status_code=404, detail="Target user not found in this organization.")

    owner_id = await fetch_org_owner_id(supabase, actor.org_id)
    target_is_owner = (owner_id is not None) and (target_user_id == owner_id)
    target_role = str(target_member.get("role") or "member")

    allowed, err = can_view_teammate_data(actor, target_is_owner, target_role)
    if not allowed:
        raise HTTPException(status_code=403, detail=err)

    # 1. Query ONLY company statuses (never descriptions, names, or domains)
    comp_res = await (
        supabase.table(COMPANIES_TABLE)
        .select("status")
        .eq("org_id", actor.org_id)
        .eq("discovered_by_user_id", target_user_id)
        .execute()
    )
    comp_rows = comp_res.data or []
    pending_companies = 0
    approved_companies = 0
    rejected_companies = 0
    replied_companies = 0
    for row in comp_rows:
        st = str(row.get("status") or "").strip().lower()
        if st in {"pending", "pending_review"}:
            pending_companies += 1
        elif st == "approved":
            approved_companies += 1
        elif st == "rejected":
            rejected_companies += 1
        elif st == "replied":
            replied_companies += 1

    # 2. Query ONLY email statuses (never subjects or bodies)
    email_res = await (
        supabase.table(EMAILS_TABLE)
        .select("status")
        .eq("sent_by_org_id", actor.org_id)
        .eq("sent_by_user_id", target_user_id)
        .execute()
    )
    email_rows = email_res.data or []
    draft_emails = 0
    sent_emails = 0
    replied_emails = 0
    for row in email_rows:
        st = str(row.get("status") or "").strip().lower()
        if st == "draft":
            draft_emails += 1
        elif st == "sent":
            sent_emails += 1
        elif st == "replied":
            replied_emails += 1

    # 3. Targeted country from user_profiles
    targeted_country: str | None = None
    try:
        prof_res = await (
            supabase.table(USER_PROFILES_TABLE)
            .select("selected_country")
            .eq("org_id", actor.org_id)
            .eq("user_id", target_user_id)
            .limit(1)
            .execute()
        )
        if prof_res and prof_res.data:
            raw_country = prof_res.data[0].get("selected_country")
            targeted_country = str(raw_country).strip() if raw_country else None
    except Exception:
        pass

    # 4. Per-user daily email limit & remaining quota
    quota = await get_user_quota_summary(
        org_id=actor.org_id,
        user_id=target_user_id,
        supabase=supabase,
    )

    return OrgMemberSummaryRecord(
        user_id=target_user_id,
        org_id=actor.org_id,
        role=target_role,
        full_name=target_member.get("full_name"),
        email=target_member.get("email"),
        targeted_country=targeted_country,
        pending_companies_count=pending_companies,
        approved_companies_count=approved_companies,
        rejected_companies_count=rejected_companies,
        replied_companies_count=replied_companies,
        draft_emails_count=draft_emails,
        sent_emails_count=sent_emails,
        replied_emails_count=replied_emails,
        daily_email_limit=int(quota.get("daily_limit") or 25),
        emails_sent_today=int(quota.get("sent_today") or 0),
        emails_remaining_today=int(quota.get("remaining_today") or 0),
        domain_reputation=str(quota.get("domain_reputation") or "WARMING_UP"),
        spam_risk_score=float(quota.get("spam_risk_score") or 20.0),
    )


async def list_member_companies(
    actor: ActorContext,
    target_user_id: str,
) -> List[Dict[str, Any]]:
    """Blocked: company descriptions and lists are private; callers must use /summary."""
    raise HTTPException(
        status_code=403,
        detail="Detailed company descriptions are restricted. Use the member summary counts endpoint.",
    )


async def list_member_emails(
    actor: ActorContext,
    target_user_id: str,
) -> List[Dict[str, Any]]:
    """Blocked: email subjects and bodies are private; callers must use /summary."""
    raise HTTPException(
        status_code=403,
        detail="Detailed email contents are restricted. Use the member summary counts endpoint.",
    )


__all__ = [
    "get_member_activity_summary",
    "list_member_companies",
    "list_member_emails",
]
