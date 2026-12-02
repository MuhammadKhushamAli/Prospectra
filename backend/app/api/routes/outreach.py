"""API routes for queuing outreach email dispatch and IMAP mailbox reply checks on the ARQ worker."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.api.auth import authorize_org_member
from app.api.routes.helpers.jobs_helpers import (
    broadcast_job_webhook,
    build_started_webhook_payload,
)
from app.core.arq_config import enqueue_arq_job
from app.domain.reputation.reputation_service import get_user_quota_summary
from app.email.helpers.outreach_db_helpers import (
    fetch_email_with_company,
    lookup_company_recipient_emails,
)
from app.email.models import (
    CheckRepliesApiRequest,
    CheckRepliesApiResponse,
    SendEmailApiRequest,
    SendEmailApiResponse,
)
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import CONTACTS_TABLE, EMAILS_TABLE
from app.utils.helpers.db_status_helpers import set_email_status_safe

router = APIRouter()
_set_email_status_safe = set_email_status_safe


def _is_daily_limit_error(exc: Exception) -> bool:
    return "DAILY_EMAIL_LIMIT_EXCEEDED" in str(exc)


@router.post("/send-email", response_model=SendEmailApiResponse)
async def send_email_endpoint(body: SendEmailApiRequest):
    """Authenticate member, enforce DB daily send quota, mark email 'approved', and enqueue SMTP dispatch job."""
    try:
        authenticated_user_id = await authorize_org_member(body.token, body.org_id)
    except HTTPException:
        raise
    except Exception as auth_err:
        raise HTTPException(status_code=401, detail=f"Unauthorized: {str(auth_err)}") from auth_err

    supabase = await get_supabase_client()
    email_row = await fetch_email_with_company(supabase, body.email_id, EMAILS_TABLE)
    if str(email_row.get("status") or "").strip().lower() == "sent":
        raise HTTPException(status_code=400, detail="This outreach email has already been sent.")

    target_company_id = body.company_id or email_row.get("company_id")
    effective_recipients: list[str] = []
    if body.recipient_emails and len(body.recipient_emails) > 0:
        effective_recipients = [r.strip() for r in body.recipient_emails if r and r.strip()]
    elif isinstance(email_row.get("recipient_emails"), list) and email_row.get("recipient_emails"):
        effective_recipients = [str(r).strip() for r in email_row["recipient_emails"] if r and str(r).strip()]
    elif email_row.get("recipient_email"):
        effective_recipients = [str(email_row["recipient_email"]).strip()]
    elif target_company_id:
        effective_recipients = await lookup_company_recipient_emails(
            supabase=supabase,
            company_id=target_company_id,
            contact_id=email_row.get("contact_id"),
            contacts_table=CONTACTS_TABLE,
        )

    if not effective_recipients:
        raise HTTPException(
            status_code=400,
            detail="No recipient email addresses found for this company. Please select at least one recipient.",
        )

    approve_payload: dict = {
        "status": "approved",
        "sent_by_user_id": authenticated_user_id,
        "sent_by_org_id": body.org_id,
        "recipient_emails": effective_recipients,
        "recipient_email": effective_recipients[0],
    }

    try:
        await (
            supabase.table(EMAILS_TABLE)
            .update(approve_payload)
            .eq("id", body.email_id)
            .execute()
        )
    except Exception as db_exc:
        if _is_daily_limit_error(db_exc):
            quota = await get_user_quota_summary(
                org_id=body.org_id,
                user_id=authenticated_user_id,
                supabase=supabase,
            )
            raise HTTPException(
                status_code=429,
                detail={
                    "code": "DAILY_EMAIL_LIMIT_EXCEEDED",
                    "message": (
                        f"Daily email send limit reached ({quota['sent_today']}/{quota['daily_limit']} sent today, "
                        f"{quota['remaining_today']} remaining). Please wait for your daily quota to reset."
                    ),
                    **quota,
                },
            ) from db_exc
        raise

    job_id = await enqueue_arq_job(
        "send_email_arq_task",
        body.org_id,
        body.email_id,
        body.company_id,
        effective_recipients,
        body.custom_subject,
        body.custom_body,
        authenticated_user_id,
    )
    if job_id is None:
        await _set_email_status_safe(body.email_id, "draft")
        raise HTTPException(status_code=503, detail="Failed to enqueue email send job in Redis")

    started_msg = "Sending outreach email..."
    await broadcast_job_webhook(
        build_started_webhook_payload(
            job_id=job_id,
            task_name="send_email_arq_task",
            org_id=body.org_id,
            user_id=authenticated_user_id,
            company_id=body.company_id,
            email_id=body.email_id,
            message=started_msg,
        )
    )

    return SendEmailApiResponse(
        status="queued",
        email_id=body.email_id,
        job_id=job_id,
        message=started_msg,
        recipients_sent=effective_recipients,
    )


@router.post("/check-replies", response_model=CheckRepliesApiResponse)
async def check_replies_endpoint(body: CheckRepliesApiRequest):
    """Authenticate member and enqueue an IMAP reply detection job on the ARQ worker."""
    try:
        authenticated_user_id = await authorize_org_member(body.token, body.org_id)
    except HTTPException:
        raise
    except Exception as auth_err:
        raise HTTPException(status_code=401, detail=f"Unauthorized: {str(auth_err)}") from auth_err

    job_id = await enqueue_arq_job(
        "check_email_replies_arq_task",
        body.org_id,
    )
    if job_id is None:
        raise HTTPException(status_code=503, detail="Failed to enqueue IMAP reply check job in Redis")

    await broadcast_job_webhook(
        build_started_webhook_payload(
            job_id=job_id,
            task_name="check_email_replies_arq_task",
            org_id=body.org_id,
            user_id=authenticated_user_id,
            message="Checking mailbox for new replies...",
        )
    )

    return CheckRepliesApiResponse(
        status="queued",
        job_id=job_id,
        replies_detected=0,
        details=[],
    )


__all__ = [
    "EMAILS_TABLE",
    "_set_email_status_safe",
    "check_replies_endpoint",
    "router",
    "send_email_endpoint",
]
