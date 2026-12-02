"""Helper functions for ARQ worker tasks, pre-checks, status updates, and webhook notifications."""

from __future__ import annotations

import asyncio
from typing import Any, Awaitable, Callable

from app.core.arq_config import trigger_job_webhook, update_job_status
from app.core.logging_config import get_node_logger
from app.domain.verification.reverify import (
    OrgVerificationHealth,
    get_org_verification_health_from_db,
)
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import COMPANIES_TABLE, EMAILS_TABLE

logger = get_node_logger("arq_worker")


async def notify_org_verification_health(
    job_id: str,
    health: OrgVerificationHealth,
    user_id: str | None = None,
    redis_conn: Any | None = None,
    update_redis_job: bool = True,
) -> str:
    """Update Redis job status (optional) and fire `org_verification_check` webhook."""
    status = "done" if health.is_fully_verified else "failed"
    err = None if health.is_fully_verified else health.message

    if update_redis_job:
        try:
            await update_job_status(
                job_id=job_id,
                task_name="org_verification_check",
                status=status,
                error=err,
                redis_conn=redis_conn,
            )
        except Exception as exc:
            logger.error(f"[ARQ WORKER] Redis status update failed for {job_id}: {exc}")

    try:
        await trigger_job_webhook(
            job_id=job_id,
            task_name="org_verification_check",
            org_id=health.org_id,
            user_id=user_id,
            status=status,
            message=health.message,
            error=err,
            domain_verified=health.domain_verified,
            email_verified=health.email_verified,
            domain_error=health.domain_error,
            email_error=health.email_error,
            verification_code=health.verification_code,
        )
    except Exception as exc:
        logger.error(f"[ARQ WORKER] org_verification_check webhook failed for {job_id}: {exc}")

    return "done" if health.is_fully_verified else "not_done"


async def ensure_org_verified_for_worker_task(
    *,
    org_id: str,
    job_id: str,
    task_name: str,
    redis_conn: Any | None = None,
    user_id: str | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
    cleanup_coro_factory: Callable[[], Awaitable[Any]] | None = None,
) -> str | None:
    """Return None when `org_id` is verified; otherwise run cleanup, broadcast failure webhooks, and return 'not_done'."""
    health = await get_org_verification_health_from_db(org_id)
    if health.is_fully_verified:
        return None

    logger.warning(
        f"[ARQ WORKER] Blocking {task_name} ({job_id}) for unverified org {org_id}: code={health.verification_code}"
    )
    if cleanup_coro_factory is not None:
        try:
            await cleanup_coro_factory()
        except Exception as cleanup_exc:
            logger.warning(f"[ARQ WORKER] Verification-block cleanup failed for {job_id}: {cleanup_exc}")

    await notify_org_verification_health(
        job_id=f"verify-guard-{job_id}",
        health=health,
        user_id=user_id,
        redis_conn=redis_conn,
        update_redis_job=False,
    )
    return await mark_job_failed_and_notify(
        job_id=job_id,
        task_name=task_name,
        org_id=org_id,
        user_id=user_id,
        company_id=company_id,
        email_id=email_id,
        message=health.message,
        error=health.verification_code,
        redis_conn=redis_conn,
    )


async def precheck_company_and_email_for_writer(
    target_company_id: str,
    job_id: str,
    redis_conn: Any | None = None,
    org_id: str | None = None,
    user_id: str | None = None,
) -> str | None:
    """Return 'not_done' if company is rejected, 'done' if email already exists, or None to proceed."""
    try:
        supabase = await get_supabase_client()
        comp_res = (
            await supabase.table(COMPANIES_TABLE)
            .select("id, status")
            .eq("id", target_company_id)
            .limit(1)
            .execute()
        )
        comp_row = comp_res.data[0] if (comp_res and comp_res.data) else None
        if comp_row and str(comp_row.get("status") or "").strip().lower() == "rejected":
            logger.warning(f"[ARQ WORKER] Company {target_company_id} is rejected. Aborting email writer task.")
            return await mark_job_failed_and_notify(
                job_id=job_id,
                task_name="write_email_arq_task",
                org_id=org_id,
                user_id=user_id,
                company_id=target_company_id,
                message="Company is rejected. Email generation is not allowed.",
                error="Company is rejected. Email generation is not allowed.",
                redis_conn=redis_conn,
            )

        email_res = (
            await supabase.table(EMAILS_TABLE)
            .select("id, status")
            .eq("company_id", target_company_id)
            .limit(10)
            .execute()
        )
        active_emails = [
            row
            for row in (email_res.data or [])
            if str(row.get("status") or "").strip().lower() != "rejected"
        ]
        if active_emails:
            logger.warning(f"[ARQ WORKER] Email already generated for company {target_company_id}. Aborting email writer task.")
            return await mark_job_done_and_notify(
                job_id=job_id,
                task_name="write_email_arq_task",
                org_id=org_id,
                user_id=user_id,
                company_id=target_company_id,
                message="Outreach email draft already exists and is ready for review.",
                redis_conn=redis_conn,
            )
    except Exception as precheck_err:
        logger.warning(f"[ARQ WORKER] Pre-check warning for {target_company_id}: {precheck_err}")
    return None


async def mark_job_done_and_notify(
    job_id: str,
    task_name: str,
    org_id: str | None,
    message: str,
    redis_conn: Any | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
    user_id: str | None = None,
) -> str:
    """Update job status in Redis to 'done' and fire the 'done' webhook if org_id is present."""
    try:
        await update_job_status(
            job_id=job_id,
            task_name=task_name,
            status="done",
            redis_conn=redis_conn,
        )
    except Exception as exc:
        logger.error(f"[ARQ WORKER] Redis status update ('done') failed for {job_id}: {exc}")

    if org_id:
        try:
            await trigger_job_webhook(
                job_id=job_id,
                task_name=task_name,
                org_id=org_id,
                user_id=user_id,
                company_id=company_id,
                email_id=email_id,
                status="done",
                message=message,
            )
        except Exception as exc:
            logger.error(f"[ARQ WORKER] Webhook ('done') failed for {job_id}: {exc}")
    return "done"


async def mark_job_failed_and_notify(
    job_id: str,
    task_name: str,
    org_id: str | None,
    message: str,
    error: str,
    redis_conn: Any | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
    user_id: str | None = None,
) -> str:
    """Update job status in Redis to 'failed' and ALWAYS attempt to fire the 'failed' webhook."""
    try:
        await update_job_status(
            job_id=job_id,
            task_name=task_name,
            status="failed",
            error=error,
            redis_conn=redis_conn,
        )
    except Exception as exc:
        logger.error(f"[ARQ WORKER] Redis status update ('failed') failed for {job_id}: {exc}")

    if org_id:
        try:
            await trigger_job_webhook(
                job_id=job_id,
                task_name=task_name,
                org_id=org_id,
                user_id=user_id,
                company_id=company_id,
                email_id=email_id,
                status="failed",
                message=message,
                error=error,
            )
        except Exception as exc:
            logger.error(f"[ARQ WORKER] Webhook ('failed') failed for {job_id}: {exc}")
    return "not_done"


async def shielded_notify_job_failure(
    job_id: str,
    task_name: str,
    org_id: str | None,
    message: str,
    error: str,
    redis_conn: Any | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
    user_id: str | None = None,
    cleanup_coro_factory: Callable[[], Awaitable[Any]] | None = None,
) -> str:
    """Run failure cleanup, Redis status update, and frontend webhook inside a shielded detached task.

    Safe to await inside `except asyncio.CancelledError` (e.g. ARQ job timeout or worker cancellation)
    so the frontend webhook is still delivered reliably.
    """

    async def _run() -> str:
        if cleanup_coro_factory is not None:
            try:
                await cleanup_coro_factory()
            except Exception as cleanup_exc:
                logger.warning(f"[ARQ WORKER] Cleanup error during failure handling for {job_id}: {cleanup_exc}")
        return await mark_job_failed_and_notify(
            job_id=job_id,
            task_name=task_name,
            org_id=org_id,
            user_id=user_id,
            message=message,
            error=error,
            redis_conn=redis_conn,
            company_id=company_id,
            email_id=email_id,
        )

    notify_task = asyncio.create_task(_run())
    try:
        return await asyncio.wait_for(asyncio.shield(notify_task), timeout=10.0)
    except BaseException:
        # Even if the outer ARQ task is cancelled again, `notify_task` remains scheduled on the loop.
        return "not_done"
